#!/usr/bin/env python3
"""Offline stdlib unittest suite for scripts/heartbeat.sh."""

from __future__ import annotations

from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import subprocess
import threading
import unittest

ROOT = Path(__file__).resolve().parent.parent
HEARTBEAT_SCRIPT = ROOT / "scripts" / "heartbeat.sh"
TEST_KEY = "fg_" + "b" * 16 + "_hb"


class HeartbeatStubServer:
    def __init__(self, *, dlq_pending: int = 0, entities_count: int = 2) -> None:
        self.dlq_pending = dlq_pending
        self.entities_count = entities_count
        self.deleted_uuids: list[str] = []
        self.episode_uuid = "11111111-2222-4333-8444-555555555555"
        parent = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: object) -> None:  # noqa: A002
                return

            def _send(self, code: int, body: dict[str, object]) -> None:
                raw = json.dumps(body).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self) -> None:  # noqa: N802
                if self.path == "/health":
                    self._send(200, {"status": "ok"})
                    return
                if self.headers.get("Authorization") != f"Bearer {TEST_KEY}":
                    self._send(401, {"error": "unauthorized"})
                    return
                if self.path == "/v1/status":
                    self._send(
                        200,
                        {
                            "status": "ok",
                            "counts": {
                                "episodes": 10,
                                "entities": 20,
                                "edges": 30,
                                "dlq_pending": parent.dlq_pending,
                            },
                        },
                    )
                    return
                if self.path == f"/v1/episodes/{parent.episode_uuid}/entities":
                    entities = [
                        {"uuid": f"ent-{i}", "name": f"Entity {i}"}
                        for i in range(parent.entities_count)
                    ]
                    self._send(200, {"entities": entities, "count": len(entities)})
                    return
                self._send(404, {"error": "not_found"})

            def do_POST(self) -> None:  # noqa: N802
                length = int(self.headers.get("Content-Length", "0"))
                if length > 0:
                    _ = self.rfile.read(length)
                if self.headers.get("Authorization") != f"Bearer {TEST_KEY}":
                    self._send(401, {"error": "unauthorized"})
                    return
                if self.path == "/mcp":
                    self._send(200, {"jsonrpc": "2.0", "id": 1, "result": {"tools": [{"name": "get_status"}]}})
                    return
                if self.path == "/v1/episodes":
                    self._send(202, {"episode_uuid": parent.episode_uuid, "status": "queued"})
                    return
                if self.path == "/v1/search/nodes":
                    self._send(200, {"nodes": [{"uuid": "ent-0", "name": "Entity 0"}], "count": 1})
                    return
                self._send(404, {"error": "not_found"})

            def do_DELETE(self) -> None:  # noqa: N802
                if self.headers.get("Authorization") != f"Bearer {TEST_KEY}":
                    self._send(401, {"error": "unauthorized"})
                    return
                if self.path.startswith("/v1/episodes/"):
                    parent.deleted_uuids.append(self.path.split("/")[-1])
                    self._send(200, {"deleted": True})
                    return
                self._send(404, {"error": "not_found"})

        self._server = HTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self._server.server_port}"
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)

    def __enter__(self) -> "HeartbeatStubServer":
        self._thread.start()
        return self

    def __exit__(self, *args: object) -> None:
        self._server.shutdown()
        self._server.server_close()


class HeartbeatScriptTests(unittest.TestCase):
    def _clean_env(self) -> dict[str, str]:
        env = {
            k: v
            for k, v in os.environ.items()
            if k not in {"HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "API_KEY"}
            and "ACCESS_CLIENT" not in k
        }
        env["NO_PROXY"] = "127.0.0.1,localhost"
        env["no_proxy"] = "127.0.0.1,localhost"
        env["API_KEY"] = TEST_KEY
        return env

    def test_read_only_heartbeat_passes_and_enforces_dlq_gate(self) -> None:
        env = self._clean_env()
        with HeartbeatStubServer(dlq_pending=0) as stub:
            res = subprocess.run(
                ["bash", str(HEARTBEAT_SCRIPT), "--url", stub.url],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, f"stdout={res.stdout}\nstderr={res.stderr}")
            self.assertIn("Heartbeat passed (3/3 checks).", res.stdout)

        with HeartbeatStubServer(dlq_pending=3) as stub:
            res_fail = subprocess.run(
                ["bash", str(HEARTBEAT_SCRIPT), "--url", stub.url],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(res_fail.returncode, 0)
            self.assertIn("FAIL [2/3]", res_fail.stderr)

    def test_write_probe_round_trip_and_cleanup(self) -> None:
        env = self._clean_env()
        with HeartbeatStubServer(dlq_pending=0, entities_count=2) as stub:
            res = subprocess.run(
                ["bash", str(HEARTBEAT_SCRIPT), "--url", stub.url, "--write-probe", "--timeout", "5"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, f"stdout={res.stdout}\nstderr={res.stderr}")
            self.assertIn("Heartbeat passed (4/4 checks).", res.stdout)
            self.assertEqual(stub.deleted_uuids, [stub.episode_uuid])

        # Even if extraction times out (0 entities), trap cleanup still deletes the synthetic episode
        with HeartbeatStubServer(dlq_pending=0, entities_count=0) as stub:
            res_timeout = subprocess.run(
                ["bash", str(HEARTBEAT_SCRIPT), "--url", stub.url, "--write-probe", "--timeout", "1"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(res_timeout.returncode, 0)
            self.assertIn("FAIL [4/4]", res_timeout.stderr)
            self.assertEqual(stub.deleted_uuids, [stub.episode_uuid])


if __name__ == "__main__":
    unittest.main()
