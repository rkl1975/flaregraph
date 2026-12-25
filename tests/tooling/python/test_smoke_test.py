#!/usr/bin/env python3
"""Offline stdlib unittest suite for scripts/smoke-test.sh."""

from __future__ import annotations

from http.server import BaseHTTPRequestHandler
import json
import subprocess
import unittest

from _helpers import (
    REPO_ROOT,
    LocalHttpStubServer,
    clean_probe_env,
    send_json,
    send_raw,
)


SMOKE_SCRIPT = REPO_ROOT / "scripts" / "smoke-test.sh"
TEST_SMOKE_KEY = "fg_" + "a" * 16 + "_smoke"
TEST_ACCESS_ID = "cid" + "-123"
TEST_ACCESS_SECRET = "cs" + "ec-" + "456"
INVALID_NON_FG_ARG = "not-" + "fg-" + "val"
HALF_ACCESS_ID = "cid" + "-only"


def make_smoke_server(
    *,
    require_access: bool = False,
    clear_status: int = 403,
    mcp_allow: str | None = "POST",
    mcp_tools: list[dict[str, str]] | None = None,
    mcp_mode: str = "json",
    dlq_pending: int = 0,
) -> tuple[LocalHttpStubServer, list[tuple[str, str, dict[str, str]]]]:
    requests_seen: list[tuple[str, str, dict[str, str]]] = []
    tools = [{"name": "get_status"}] if mcp_tools is None else mcp_tools

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:  # noqa: A002
            return

        def _record(self) -> dict[str, str]:
            hdrs = {k.lower(): v for k, v in self.headers.items()}
            requests_seen.append((self.command, self.path, hdrs))
            return hdrs

        def _check_access(self, hdrs: dict[str, str]) -> bool:
            if not require_access:
                return True
            return (
                hdrs.get("cf-access-client-id") == TEST_ACCESS_ID
                and hdrs.get("cf-access-client-secret") == TEST_ACCESS_SECRET
            )

        def do_GET(self) -> None:  # noqa: N802
            hdrs = self._record()
            if self.path == "/health":
                send_json(self, 200, {"status": "ok"})
                return
            if not self._check_access(hdrs):
                send_json(self, 403, {"error": "access_denied"})
                return
            if self.path.startswith("/v1/status"):
                if hdrs.get("authorization") == f"Bearer {TEST_SMOKE_KEY}":
                    send_json(self, 200, {"status": "ok", "counts": {"dlq_pending": dlq_pending}})
                else:
                    send_json(self, 401, {"error": "unauthorized"})
                return
            if self.path == "/mcp":
                extra = {"Allow": mcp_allow} if mcp_allow is not None else None
                send_json(self, 405, {"error": "method_not_allowed"}, extra)
                return
            send_json(self, 404, {"error": "not_found"})

        def do_POST(self) -> None:  # noqa: N802
            hdrs = self._record()
            length = int(hdrs.get("content-length", "0"))
            if length > 0:
                _ = self.rfile.read(length)
            if not self._check_access(hdrs):
                send_json(self, 403, {"error": "access_denied"})
                return
            if self.path.startswith("/v1/graph/clear"):
                send_json(self, clear_status, {"error": "insufficient_scope"})
                return
            if self.path == "/mcp":
                accept = hdrs.get("accept", "")
                if "application/json" not in accept or "text/event-stream" not in accept:
                    send_json(self, 406, {"error": "not_acceptable"})
                    return
                payload: dict[str, object] = {"jsonrpc": "2.0", "id": 1, "result": {"tools": tools}}
                if mcp_mode == "sse":
                    send_raw(
                        self,
                        200,
                        "text/event-stream",
                        f"event: message\ndata: {json.dumps(payload)}\n\n",
                    )
                elif mcp_mode == "sse_multi":
                    body = (
                        "event: endpoint\ndata: /mcp\n\n"
                        f"event: message\ndata: {json.dumps(payload)}\n\n"
                    )
                    send_raw(self, 200, "text/event-stream", body)
                else:
                    send_json(self, 200, payload)
                return
            send_json(self, 404, {"error": "not_found"})

    return LocalHttpStubServer(Handler), requests_seen


class SmokeScriptTests(unittest.TestCase):
    def test_refuses_non_fg_api_key(self) -> None:
        res = subprocess.run(
            ["bash", str(SMOKE_SCRIPT), "--url", "http://127.0.0.1:9", "--api-key", INVALID_NON_FG_ARG],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("fg_", res.stderr)

    def test_passes_all_six_probes_without_access_headers_and_via_env_api_key(self) -> None:
        env = clean_probe_env()
        env["API_KEY"] = TEST_SMOKE_KEY
        stub, requests_seen = make_smoke_server(require_access=False)
        with stub:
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
            mcp_posts = [h for m, p, h in requests_seen if m == "POST" and p == "/mcp"]
            self.assertEqual(len(mcp_posts), 1)
            self.assertIn("application/json", mcp_posts[0].get("accept", ""))
            self.assertIn("text/event-stream", mcp_posts[0].get("accept", ""))

    def test_passes_with_sse_and_multi_event_sse_mcp_responses(self) -> None:
        for mode in ("sse", "sse_multi"):
            with self.subTest(mode=mode):
                env = clean_probe_env()
                env["API_KEY"] = TEST_SMOKE_KEY
                stub, _ = make_smoke_server(mcp_mode=mode)
                with stub:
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
        env = clean_probe_env()
        env["API_KEY"] = TEST_SMOKE_KEY
        stub_clear, _ = make_smoke_server(clear_status=200)
        with stub_clear:
            res = subprocess.run(
                ["bash", str(SMOKE_SCRIPT), "--url", stub_clear.url],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(res.returncode, 0)
            self.assertIn("FAIL [4/6]", res.stderr)

        # 2. Missing Allow: POST on GET /mcp fails
        stub_allow, _ = make_smoke_server(mcp_allow=None)
        with stub_allow:
            res = subprocess.run(
                ["bash", str(SMOKE_SCRIPT), "--url", stub_allow.url],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(res.returncode, 0)
            self.assertIn("FAIL [5/6]", res.stderr)

        # 3. Empty tools list from POST /mcp fails
        stub_tools, _ = make_smoke_server(mcp_tools=[])
        with stub_tools:
            res = subprocess.run(
                ["bash", str(SMOKE_SCRIPT), "--url", stub_tools.url],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(res.returncode, 0)
            self.assertIn("FAIL [6/6]", res.stderr)

        # 4. Half-set Access env vars fail before sending probes
        half_env = clean_probe_env()
        half_env["API_KEY"] = TEST_SMOKE_KEY
        half_env["SMOKE_CF_ACCESS_CLIENT_ID"] = HALF_ACCESS_ID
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
        env = clean_probe_env()
        env["SMOKE_CF_ACCESS_CLIENT_ID"] = TEST_ACCESS_ID
        env["SMOKE_CF_ACCESS_CLIENT_SECRET"] = TEST_ACCESS_SECRET
        stub, requests_seen = make_smoke_server(require_access=True)
        with stub:
            res = subprocess.run(
                ["bash", str(SMOKE_SCRIPT), "--url", stub.url, "--api-key", TEST_SMOKE_KEY],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, f"stdout={res.stdout}\nstderr={res.stderr}")
            non_health = [(m, p, h) for m, p, h in requests_seen if p != "/health"]
            self.assertEqual(len(non_health), 5)
            for method, path, hdrs in non_health:
                self.assertEqual(hdrs.get("cf-access-client-id"), TEST_ACCESS_ID, f"{method} {path}")
                self.assertEqual(hdrs.get("cf-access-client-secret"), TEST_ACCESS_SECRET, f"{method} {path}")

    def test_dlq_pending_warns_and_enforces_max_dlq_threshold(self) -> None:
        env = clean_probe_env()
        env["API_KEY"] = TEST_SMOKE_KEY

        # 1. Zero DLQ backlog passes cleanly with no warning
        stub_zero, _ = make_smoke_server(dlq_pending=0)
        with stub_zero:
            res = subprocess.run(
                ["bash", str(SMOKE_SCRIPT), "--url", stub_zero.url, "--max-dlq", "0"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, f"stdout={res.stdout}\nstderr={res.stderr}")
            self.assertIn("dlq_pending=0", res.stdout)
            self.assertNotIn("WARN [3/6]", res.stderr)

        # 2. Non-zero DLQ backlog without --max-dlq warns on stderr
        stub_warn, _ = make_smoke_server(dlq_pending=5)
        with stub_warn:
            res = subprocess.run(
                ["bash", str(SMOKE_SCRIPT), "--url", stub_warn.url],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, f"stdout={res.stdout}\nstderr={res.stderr}")
            self.assertIn("WARN [3/6]", res.stderr)
            self.assertIn("dlq_pending=5", res.stderr)

        # 3. Non-zero DLQ backlog exceeding --max-dlq fails closed on check 3
        stub_fail, _ = make_smoke_server(dlq_pending=5)
        with stub_fail:
            res = subprocess.run(
                ["bash", str(SMOKE_SCRIPT), "--url", stub_fail.url, "--max-dlq", "0"],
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


if __name__ == "__main__":
    unittest.main()
