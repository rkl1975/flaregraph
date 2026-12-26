#!/usr/bin/env python3
"""Offline stdlib unittest suite for scripts/heartbeat.sh."""

from __future__ import annotations

from http.server import BaseHTTPRequestHandler
import json
from pathlib import Path
import subprocess
import tempfile
import unittest

from _helpers import (
    REPO_ROOT,
    LocalHttpStubServer,
    clean_probe_env,
    send_json,
    send_raw,
)


HEARTBEAT_SCRIPT = REPO_ROOT / "scripts" / "heartbeat.sh"
TEST_KEY = "fg_" + "b" * 16 + "_hb"
TEST_ACCESS_ID = "cid" + "-hb-1"
TEST_ACCESS_SECRET = "cs" + "ec-" + "hb-2"
EPISODE_UUID = "11111111-2222-4333-8444-555555555555"


def make_heartbeat_server(
    *,
    dlq_pending: int = 0,
    entities_count: int = 2,
    require_access: bool = False,
    mcp_mode: str = "json",
    status_body_override: dict[str, object] | str | None = None,
    episode_body_override: dict[str, object] | list[object] | str | None = None,
    delete_status_override: int | None = None,
) -> tuple[LocalHttpStubServer, list[str]]:
    deleted_uuids: list[str] = []
    confirm_token = "fgct_heartbeat_confirm"

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:  # noqa: A002
            return

        def _check_access(self) -> bool:
            if not require_access:
                return True
            return (
                self.headers.get("CF-Access-Client-Id") == TEST_ACCESS_ID
                and self.headers.get("CF-Access-Client-Secret") == TEST_ACCESS_SECRET
            )

        def do_GET(self) -> None:  # noqa: N802
            if self.path == "/health":
                send_json(self, 200, {"status": "ok"})
                return
            if not self._check_access():
                send_json(self, 403, {"error": "access_denied"})
                return
            if self.headers.get("Authorization") != f"Bearer {TEST_KEY}":
                send_json(self, 401, {"error": "unauthorized"})
                return
            if self.path == "/v1/status":
                if isinstance(status_body_override, str):
                    send_raw(self, 200, "application/json", status_body_override)
                elif status_body_override is not None:
                    send_json(self, 200, status_body_override)
                else:
                    send_json(
                        self,
                        200,
                        {
                            "status": "ok",
                            "counts": {
                                "episodes": 10,
                                "entities": 20,
                                "edges": 30,
                                "dlq_pending": dlq_pending,
                            },
                        },
                    )
                return
            if self.path == f"/v1/episodes/{EPISODE_UUID}/entities":
                entities = [
                    {"uuid": f"ent-{i}", "name": f"Entity {i}"}
                    for i in range(entities_count)
                ]
                send_json(self, 200, {"entities": entities, "count": len(entities)})
                return
            send_json(self, 404, {"error": "not_found"})

        def do_POST(self) -> None:  # noqa: N802
            length = int(self.headers.get("Content-Length", "0"))
            if length > 0:
                _ = self.rfile.read(length)
            if not self._check_access():
                send_json(self, 403, {"error": "access_denied"})
                return
            if self.headers.get("Authorization") != f"Bearer {TEST_KEY}":
                send_json(self, 401, {"error": "unauthorized"})
                return
            if self.path == "/mcp":
                payload: dict[str, object] = {
                    "jsonrpc": "2.0",
                    "id": 1,
                    "result": {"tools": [{"name": "get_status"}]},
                }
                if mcp_mode == "sse_multi":
                    body = (
                        "event: endpoint\ndata: /mcp\n\n"
                        f"event: message\ndata: {json.dumps(payload)}\n\n"
                    )
                    send_raw(self, 200, "text/event-stream", body)
                else:
                    send_json(self, 200, payload)
                return
            if self.path == "/v1/episodes":
                if isinstance(episode_body_override, str):
                    send_raw(self, 202, "application/json", episode_body_override)
                elif isinstance(episode_body_override, list):
                    send_raw(self, 202, "application/json", json.dumps(episode_body_override))
                elif episode_body_override is not None:
                    send_json(self, 202, episode_body_override)
                else:
                    send_json(self, 202, {"episode_uuid": EPISODE_UUID, "status": "queued"})
                return
            if self.path == "/v1/search/nodes":
                send_json(self, 200, {"nodes": [{"uuid": "ent-0", "name": "Entity 0"}], "count": 1})
                return
            send_json(self, 404, {"error": "not_found"})

        def do_DELETE(self) -> None:  # noqa: N802
            if not self._check_access():
                send_json(self, 403, {"error": "access_denied"})
                return
            if self.headers.get("Authorization") != f"Bearer {TEST_KEY}":
                send_json(self, 401, {"error": "unauthorized"})
                return
            if self.path.startswith("/v1/episodes/"):
                if delete_status_override is not None:
                    send_json(self, delete_status_override, {"error": "delete_failed"})
                    return
                path_only, _, query = self.path.partition("?")
                ep_uuid = path_only.split("/")[-1]
                if query == "dry_run=true":
                    send_json(self, 200, {"dry_run": True, "confirm_token": confirm_token})
                    return
                if self.headers.get("X-Confirm-Token") != confirm_token:
                    send_json(self, 403, {"error": "confirm_token_required"})
                    return
                deleted_uuids.append(ep_uuid)
                send_json(self, 200, {"deleted": True})
                return
            send_json(self, 404, {"error": "not_found"})

    return LocalHttpStubServer(Handler), deleted_uuids


class HeartbeatScriptTests(unittest.TestCase):
    def _env(self) -> dict[str, str]:
        env = clean_probe_env()
        env["API_KEY"] = TEST_KEY
        return env

    def test_read_only_heartbeat_passes_and_enforces_dlq_gate(self) -> None:
        env = self._env()
        stub_ok, _ = make_heartbeat_server(dlq_pending=0)
        with stub_ok:
            res = subprocess.run(
                ["bash", str(HEARTBEAT_SCRIPT), "--url", stub_ok.url],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, f"stdout={res.stdout}\nstderr={res.stderr}")
            self.assertIn("Heartbeat passed (3/3 checks).", res.stdout)

        stub_fail, _ = make_heartbeat_server(dlq_pending=3)
        with stub_fail:
            res_fail = subprocess.run(
                ["bash", str(HEARTBEAT_SCRIPT), "--url", stub_fail.url],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(res_fail.returncode, 0)
            self.assertIn("FAIL [2/3]", res_fail.stderr)

    def test_write_probe_round_trip_and_cleanup(self) -> None:
        env = self._env()
        stub_ok, deleted_ok = make_heartbeat_server(dlq_pending=0, entities_count=2)
        with stub_ok:
            res = subprocess.run(
                ["bash", str(HEARTBEAT_SCRIPT), "--url", stub_ok.url, "--write-probe", "--timeout", "5"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, f"stdout={res.stdout}\nstderr={res.stderr}")
            self.assertIn("Heartbeat passed (4/4 checks).", res.stdout)
            self.assertEqual(deleted_ok, [EPISODE_UUID])

        # Even if extraction times out (0 entities), trap cleanup still deletes the synthetic episode
        stub_timeout, deleted_timeout = make_heartbeat_server(dlq_pending=0, entities_count=0)
        with stub_timeout:
            res_timeout = subprocess.run(
                ["bash", str(HEARTBEAT_SCRIPT), "--url", stub_timeout.url, "--write-probe", "--timeout", "1"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(res_timeout.returncode, 0)
            self.assertIn("FAIL [4/4]", res_timeout.stderr)
            self.assertEqual(deleted_timeout, [EPISODE_UUID])

        # If two-phase DELETE fails (e.g. HTTP 500), --write-probe must fail check 4/4
        stub_del_fail, deleted_fail = make_heartbeat_server(
            dlq_pending=0, entities_count=2, delete_status_override=500
        )
        with stub_del_fail:
            res_del_fail = subprocess.run(
                ["bash", str(HEARTBEAT_SCRIPT), "--url", stub_del_fail.url, "--write-probe", "--timeout", "5"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(res_del_fail.returncode, 0)
            self.assertIn("FAIL [4/4]: Failed to delete synthetic probe episode", res_del_fail.stderr)
            self.assertEqual(deleted_fail, [])

    def test_forwards_access_headers_and_handles_sse_mcp(self) -> None:
        env = self._env()
        env["SMOKE_CF_ACCESS_CLIENT_ID"] = TEST_ACCESS_ID
        env["SMOKE_CF_ACCESS_CLIENT_SECRET"] = TEST_ACCESS_SECRET
        stub, _ = make_heartbeat_server(require_access=True, mcp_mode="sse_multi")
        with stub:
            res = subprocess.run(
                ["bash", str(HEARTBEAT_SCRIPT), "--url", stub.url],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, f"stdout={res.stdout}\nstderr={res.stderr}")
            self.assertIn("Heartbeat passed (3/3 checks).", res.stdout)

    def test_missing_or_invalid_dlq_pending_fails(self) -> None:
        env = self._env()
        for label, override in (
            ("missing_counts", {"status": "ok"}),
            ("missing_dlq_pending", {"status": "ok", "counts": {}}),
        ):
            with self.subTest(case=label):
                stub_missing, _ = make_heartbeat_server(status_body_override=override)
                with stub_missing:
                    res = subprocess.run(
                        ["bash", str(HEARTBEAT_SCRIPT), "--url", stub_missing.url],
                        env=env,
                        capture_output=True,
                        text=True,
                        check=False,
                    )
                    self.assertNotEqual(res.returncode, 0)
                    self.assertIn("FAIL [2/3]", res.stderr)
                    self.assertIn("cannot verify DLQ threshold", res.stderr)

        for label, override in (
            ("string_dlq", {"status": "ok", "counts": {"dlq_pending": "bad"}}),
            ("bool_dlq", {"status": "ok", "counts": {"dlq_pending": True}}),
            ("invalid_json", "{not-json"),
        ):
            with self.subTest(case=label):
                stub_bad, _ = make_heartbeat_server(status_body_override=override)
                with stub_bad:
                    res_bad = subprocess.run(
                        ["bash", str(HEARTBEAT_SCRIPT), "--url", stub_bad.url],
                        env=env,
                        capture_output=True,
                        text=True,
                        check=False,
                    )
                    self.assertNotEqual(res_bad.returncode, 0)
                    self.assertIn("FAIL [2/3]", res_bad.stderr)

    def test_rejects_leading_zero_max_dlq_and_timeout(self) -> None:
        env = self._env()
        for bad_val in ("00", "08", "09", "010"):
            with self.subTest(flag="--max-dlq", val=bad_val):
                res = subprocess.run(
                    ["bash", str(HEARTBEAT_SCRIPT), "--url", "http://127.0.0.1:9", "--max-dlq", bad_val],
                    env=env,
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(res.returncode, 2, res.stderr)
                self.assertIn("leading zeros", res.stderr)
        for bad_val in ("0", "00", "08", "09", "010"):
            with self.subTest(flag="--timeout", val=bad_val):
                res = subprocess.run(
                    ["bash", str(HEARTBEAT_SCRIPT), "--url", "http://127.0.0.1:9", "--timeout", bad_val],
                    env=env,
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(res.returncode, 2, res.stderr)
                self.assertIn("leading zeros", res.stderr)

    def test_write_probe_invalid_episode_response_fails_cleanly_without_delete(self) -> None:
        env = self._env()
        for label, override in (
            ("malformed_json", "{not-json"),
            ("root_array", ["ep-1"]),
            ("null_uuid", {"episode_uuid": None}),
            ("int_uuid", {"episode_uuid": 123}),
            ("empty_uuid", {"episode_uuid": ""}),
            ("slash_uuid", {"episode_uuid": "bad/path"}),
            ("query_uuid", {"episode_uuid": "bad?x=1"}),
            ("hash_uuid", {"episode_uuid": "foo#bar"}),
            ("dotdot_uuid", {"episode_uuid": ".."}),
            ("crlf_uuid", {"episode_uuid": "bad\r\nid"}),
            ("space_uuid", {"episode_uuid": "bad id"}),
        ):
            with self.subTest(case=label):
                stub, deleted = make_heartbeat_server(episode_body_override=override)
                with stub:
                    res = subprocess.run(
                        ["bash", str(HEARTBEAT_SCRIPT), "--url", stub.url, "--write-probe", "--timeout", "1"],
                        env=env,
                        capture_output=True,
                        text=True,
                        check=False,
                    )
                    self.assertNotEqual(res.returncode, 0)
                    self.assertIn("FAIL [4/4]: POST /v1/episodes did not return episode_uuid", res.stderr)
                    self.assertEqual(deleted, [])

    def test_rejects_crlf_and_cleans_tmpdir(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            for label, extra_env in (
                ("api_key", {"API_KEY": TEST_KEY + "\r\nX-Evil: 1"}),
                (
                    "access_secret",
                    {
                        "API_KEY": TEST_KEY,
                        "SMOKE_CF_ACCESS_CLIENT_ID": TEST_ACCESS_ID,
                        "SMOKE_CF_ACCESS_CLIENT_SECRET": TEST_ACCESS_SECRET + "\nX-Evil: 1",
                    },
                ),
            ):
                with self.subTest(case=label):
                    env = clean_probe_env()
                    env["TMPDIR"] = tmpdir
                    env.update(extra_env)
                    res = subprocess.run(
                        ["bash", str(HEARTBEAT_SCRIPT), "--url", "http://127.0.0.1:9"],
                        env=env,
                        capture_output=True,
                        text=True,
                        check=False,
                    )
                    self.assertNotEqual(res.returncode, 0)
                    self.assertIn("CR or LF", res.stderr)
                    self.assertEqual(list(Path(tmpdir).iterdir()), [], "trap cleanup EXIT must remove TMP_DIR")

    def test_sigterm_triggers_cleanup_and_exits_143(self) -> None:
        script_text = HEARTBEAT_SCRIPT.read_text(encoding="utf-8")
        self.assertIn("trap 'exit 129' HUP", script_text)
        self.assertIn("trap 'exit 130' INT", script_text)
        self.assertIn("trap 'exit 143' TERM", script_text)
        self.assertIn("trap cleanup EXIT", script_text)

        import signal
        import time

        with tempfile.TemporaryDirectory() as tmpdir:
            stub, deleted = make_heartbeat_server(entities_count=0)
            with stub:
                env = self._env()
                env["TMPDIR"] = tmpdir
                proc = subprocess.Popen(
                    ["bash", str(HEARTBEAT_SCRIPT), "--url", stub.url, "--write-probe", "--timeout", "30"],
                    env=env,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                )
                deadline = time.monotonic() + 5.0
                while time.monotonic() < deadline and not list(Path(tmpdir).iterdir()):
                    time.sleep(0.05)
                time.sleep(0.6)
                proc.send_signal(signal.SIGTERM)
                proc.communicate(timeout=10)
                self.assertEqual(proc.returncode, 143)
                self.assertEqual(list(Path(tmpdir).iterdir()), [], "SIGTERM must trigger TMP_DIR cleanup")
                self.assertEqual(deleted, [EPISODE_UUID], "SIGTERM cleanup must delete synthetic probe episode")


if __name__ == "__main__":
    unittest.main()
