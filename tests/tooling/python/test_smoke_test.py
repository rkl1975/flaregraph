#!/usr/bin/env python3
"""Offline stdlib unittest suite for scripts/smoke-test.sh."""

from __future__ import annotations

from http.server import BaseHTTPRequestHandler
import json
import os
from pathlib import Path
import shutil
import stat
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


SMOKE_SCRIPT = REPO_ROOT / "scripts" / "smoke-test.sh"
PROBE_COMMON_LIB = REPO_ROOT / "scripts" / "lib" / "http-probe-common.sh"
TEST_SMOKE_KEY = "fg_" + "a" * 16 + "_smoke"
TEST_ACCESS_ID = "cid" + "-123"
TEST_ACCESS_SECRET = "cs" + "ec-" + "456"
INVALID_NON_FG_ARG = "not-" + "fg-" + "val"
HALF_ACCESS_ID = "cid" + "-only"


_OMIT = object()


def make_smoke_server(
    *,
    require_access: bool = False,
    clear_status: int = 403,
    mcp_allow: str | None = "POST",
    mcp_tools: list[dict[str, str]] | None = None,
    mcp_mode: str = "json",
    dlq_pending: object = 0,
    status_raw_body: str | None = None,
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
                    if status_raw_body is not None:
                        send_raw(self, 200, "application/json", status_raw_body)
                    else:
                        counts: dict[str, object] = {}
                        if dlq_pending is not _OMIT:
                            counts["dlq_pending"] = dlq_pending
                        send_json(self, 200, {"status": "ok", "counts": counts})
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

        # 4. Invalid --max-dlq values (non-numeric and leading-zero octal forms) are rejected with exit code 2
        for bad_max_dlq in ("abc", "00", "08", "09", "010"):
            with self.subTest(bad_max_dlq=bad_max_dlq):
                res_bad = subprocess.run(
                    ["bash", str(SMOKE_SCRIPT), "--url", "http://127.0.0.1:9", "--max-dlq", bad_max_dlq],
                    env=env,
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(res_bad.returncode, 2, res_bad.stderr)
                self.assertIn("leading zeros", res_bad.stderr)

    def test_status_malformed_or_unknown_dlq_fails_closed(self) -> None:
        env = clean_probe_env()
        env["API_KEY"] = TEST_SMOKE_KEY

        # 1. Invalid JSON and non-dict root/counts bodies on authenticated /v1/status fail check 3
        for case_label, raw_body in (
            ("invalid_json", "{not-json"),
            ("root_array", "[]"),
            ("root_null", "null"),
            ("root_string", '"ok"'),
            ("counts_null", '{"status":"ok","counts":null}'),
            ("counts_array", '{"status":"ok","counts":[]}'),
            ("counts_string", '{"status":"ok","counts":"bad"}'),
            ("counts_int", '{"status":"ok","counts":5}'),
        ):
            stub_bad_json, _ = make_smoke_server(status_raw_body=raw_body)
            with stub_bad_json:
                for extra_args in ([], ["--max-dlq", "0"]):
                    with self.subTest(case=case_label, extra_args=extra_args):
                        res = subprocess.run(
                            ["bash", str(SMOKE_SCRIPT), "--url", stub_bad_json.url, *extra_args],
                            env=env,
                            capture_output=True,
                            text=True,
                            check=False,
                        )
                        self.assertNotEqual(res.returncode, 0)
                        self.assertIn("FAIL [3/6]", res.stderr)
                        self.assertIn("invalid JSON", res.stderr)

        # 2. Non-integer counts.dlq_pending fails check 3 (with and without --max-dlq)
        stub_bad_dlq, _ = make_smoke_server(dlq_pending="bad")
        with stub_bad_dlq:
            for extra_args in ([], ["--max-dlq", "0"]):
                with self.subTest(case="non_integer_dlq", extra_args=extra_args):
                    res = subprocess.run(
                        ["bash", str(SMOKE_SCRIPT), "--url", stub_bad_dlq.url, *extra_args],
                        env=env,
                        capture_output=True,
                        text=True,
                        check=False,
                    )
                    self.assertNotEqual(res.returncode, 0)
                    self.assertIn("FAIL [3/6]", res.stderr)
                    self.assertIn("invalid dlq_pending", res.stderr)

        # 3. Unknown dlq_pending passes without --max-dlq, but fails closed with --max-dlq 0
        stub_unknown_dlq, _ = make_smoke_server(dlq_pending=_OMIT)
        with stub_unknown_dlq:
            res_unset = subprocess.run(
                ["bash", str(SMOKE_SCRIPT), "--url", stub_unknown_dlq.url],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res_unset.returncode, 0, f"stdout={res_unset.stdout}\nstderr={res_unset.stderr}")
            self.assertIn("dlq_pending=unknown", res_unset.stdout)

            res_gated = subprocess.run(
                ["bash", str(SMOKE_SCRIPT), "--url", stub_unknown_dlq.url, "--max-dlq", "0"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(res_gated.returncode, 0)
            self.assertIn("FAIL [3/6]", res_gated.stderr)
            self.assertIn("dlq_pending=unknown", res_gated.stderr)
            self.assertIn("--max-dlq 0", res_gated.stderr)

    def test_write_curl_header_rejects_crlf_before_writing(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cfg = Path(tmp) / "headers.curl"
            for label, payload in (
                ("cr", "X-Test: a\rb"),
                ("lf", "X-Test: a\nb"),
                ("crlf", "X-Test: a\r\nurl = http://evil.invalid"),
            ):
                with self.subTest(case=label):
                    res = subprocess.run(
                        [
                            "bash",
                            "-c",
                            'source "$1"; write_curl_header "$2" "$3"',
                            "_",
                            str(PROBE_COMMON_LIB),
                            str(cfg),
                            payload,
                        ],
                        capture_output=True,
                        text=True,
                        check=False,
                    )
                    self.assertNotEqual(res.returncode, 0)
                    self.assertIn("CR or LF", res.stderr)
                    self.assertFalse(cfg.exists(), f"{label} should not create/write config file")

            # Existing file contents remain untouched when rejected
            cfg.write_text('header = "X-Existing: 1"\n', encoding="utf-8")
            res_existing = subprocess.run(
                [
                    "bash",
                    "-c",
                    'source "$1"; write_curl_header "$2" "$3"',
                    "_",
                    str(PROBE_COMMON_LIB),
                    str(cfg),
                    "X-Bad: val\nheader = \"X-Injected: 1\"",
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(res_existing.returncode, 0)
            self.assertEqual(cfg.read_text(encoding="utf-8"), 'header = "X-Existing: 1"\n')

            # Valid header escapes backslashes and double quotes
            escaped_cfg = Path(tmp) / "escaped.curl"
            res_ok = subprocess.run(
                [
                    "bash",
                    "-c",
                    'source "$1"; write_curl_header "$2" "$3"',
                    "_",
                    str(PROBE_COMMON_LIB),
                    str(escaped_cfg),
                    'X-Test: a\\b"c',
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res_ok.returncode, 0, res_ok.stderr)
            self.assertEqual(
                escaped_cfg.read_text(encoding="utf-8"),
                'header = "X-Test: a\\\\b\\"c"\n',
            )

    def test_init_probe_curl_configs_preserves_trap_and_permissions(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            work_tmp = Path(tmp) / "owned"
            work_tmp.mkdir()
            access_cfg = work_tmp / "access.curl"
            auth_cfg = work_tmp / "auth.curl"
            marker = Path(tmp) / "trap_ran"
            env = clean_probe_env()
            env["TMPDIR"] = str(work_tmp)

            # Valid call leaves existing EXIT trap intact and creates 0600 files without extra dirs
            res = subprocess.run(
                [
                    "bash",
                    "-c",
                    'source "$1"; trap \'echo ran > "$5"\' EXIT; '
                    'init_probe_curl_configs "$2" "$3" "$4" "$6" "$7"',
                    "_",
                    str(PROBE_COMMON_LIB),
                    str(access_cfg),
                    str(auth_cfg),
                    TEST_SMOKE_KEY,
                    str(marker),
                    TEST_ACCESS_ID,
                    TEST_ACCESS_SECRET,
                ],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertTrue(marker.exists(), "caller EXIT trap must remain intact")
            self.assertEqual(sorted(p.name for p in work_tmp.iterdir()), ["access.curl", "auth.curl"])
            self.assertEqual(stat.S_IMODE(access_cfg.stat().st_mode), 0o600)
            self.assertEqual(stat.S_IMODE(auth_cfg.stat().st_mode), 0o600)

            # Rejects CR/LF in api_key or access credentials before writing config files
            for label, key, cid, csec in (
                ("api_key_lf", TEST_SMOKE_KEY + "\nextra", "", ""),
                ("access_id_cr", TEST_SMOKE_KEY, TEST_ACCESS_ID + "\rextra", TEST_ACCESS_SECRET),
                ("access_secret_crlf", TEST_SMOKE_KEY, TEST_ACCESS_ID, TEST_ACCESS_SECRET + "\r\nextra"),
            ):
                with self.subTest(case=label):
                    a_cfg = work_tmp / f"{label}_access.curl"
                    k_cfg = work_tmp / f"{label}_auth.curl"
                    res_bad = subprocess.run(
                        [
                            "bash",
                            "-c",
                            'source "$1"; init_probe_curl_configs "$2" "$3" "$4" "$5" "$6"',
                            "_",
                            str(PROBE_COMMON_LIB),
                            str(a_cfg),
                            str(k_cfg),
                            key,
                            cid,
                            csec,
                        ],
                        env=env,
                        capture_output=True,
                        text=True,
                        check=False,
                    )
                    self.assertNotEqual(res_bad.returncode, 0)
                    self.assertFalse(a_cfg.exists())
                    self.assertFalse(k_cfg.exists())

    def test_validate_worker_url_rules(self) -> None:
        cases = (
            ("https://example.workers.dev", "0", 0),
            ("http://localhost:8787", "0", 0),
            ("http://127.0.0.1:8787", "0", 0),
            ("http://[::1]:8787", "0", 0),
            ("http://example.workers.dev", "0", 2),
            ("http://example.workers.dev", "1", 0),
            ("ftp://example.workers.dev", "0", 2),
            ("", "0", 2),
        )
        for url, allow_insecure, expected_rc in cases:
            with self.subTest(url=url, allow_insecure=allow_insecure):
                res = subprocess.run(
                    [
                        "bash",
                        "-c",
                        'source "$1"; validate_worker_url "$2" "$3"',
                        "_",
                        str(PROBE_COMMON_LIB),
                        url,
                        allow_insecure,
                    ],
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(res.returncode, expected_rc, res.stderr)

    def test_smoke_rejects_crlf_and_cleans_tmpdir(self) -> None:
        stub, requests_seen = make_smoke_server(require_access=False)
        with stub, tempfile.TemporaryDirectory() as tmpdir:
            for label, extra_env in (
                ("api_key", {"API_KEY": TEST_SMOKE_KEY + "\r\nX-Evil: 1"}),
                (
                    "access_id",
                    {
                        "API_KEY": TEST_SMOKE_KEY,
                        "SMOKE_CF_ACCESS_CLIENT_ID": TEST_ACCESS_ID + "\nX-Evil: 1",
                        "SMOKE_CF_ACCESS_CLIENT_SECRET": TEST_ACCESS_SECRET,
                    },
                ),
            ):
                with self.subTest(case=label):
                    env = clean_probe_env()
                    env["TMPDIR"] = tmpdir
                    env.update(extra_env)
                    res = subprocess.run(
                        ["bash", str(SMOKE_SCRIPT), "--url", stub.url],
                        env=env,
                        capture_output=True,
                        text=True,
                        check=False,
                    )
                    self.assertNotEqual(res.returncode, 0)
                    self.assertIn("CR or LF", res.stderr)
                    self.assertEqual(requests_seen, [], "must fail closed before sending HTTP probes")
                    self.assertEqual(list(Path(tmpdir).iterdir()), [], "trap cleanup EXIT must remove TMP_DIR")

    def test_passes_without_python3_in_path(self) -> None:
        required_bins = ("bash", "curl", "grep", "tr", "chmod", "mktemp", "rm", "dirname")
        with tempfile.TemporaryDirectory() as fake_bin:
            for tool in required_bins:
                resolved = shutil.which(tool)
                self.assertIsNotNone(resolved, f"expected {tool} in host PATH")
                assert resolved is not None
                os.symlink(resolved, Path(fake_bin) / tool)

            for mode in ("json", "sse_multi"):
                with self.subTest(mode=mode):
                    env = clean_probe_env()
                    env.pop("BASH_ENV", None)
                    env.pop("ENV", None)
                    env["API_KEY"] = TEST_SMOKE_KEY
                    env["PATH"] = fake_bin
                    stub, _ = make_smoke_server(mcp_mode=mode, dlq_pending=4)
                    with stub:
                        res = subprocess.run(
                            [str(Path(fake_bin) / "bash"), str(SMOKE_SCRIPT), "--url", stub.url],
                            env=env,
                            capture_output=True,
                            text=True,
                            check=False,
                        )
                        self.assertEqual(res.returncode, 0, f"stdout={res.stdout}\nstderr={res.stderr}")
                        self.assertIn("6/6 checks", res.stdout)
                        self.assertIn("dlq_pending=unknown", res.stdout)

            # Without python3, --max-dlq 0 must fail closed because dlq_pending is unknown
            env_gated = clean_probe_env()
            env_gated.pop("BASH_ENV", None)
            env_gated.pop("ENV", None)
            env_gated["API_KEY"] = TEST_SMOKE_KEY
            env_gated["PATH"] = fake_bin
            stub_gated, _ = make_smoke_server(dlq_pending=0)
            with stub_gated:
                res_gated = subprocess.run(
                    [str(Path(fake_bin) / "bash"), str(SMOKE_SCRIPT), "--url", stub_gated.url, "--max-dlq", "0"],
                    env=env_gated,
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertNotEqual(res_gated.returncode, 0)
                self.assertIn("FAIL [3/6]", res_gated.stderr)
                self.assertIn("dlq_pending=unknown", res_gated.stderr)

            # Fallback checkers still reject invalid health/MCP payloads (including empty tools arrays) without python3
            bad_health = Path(fake_bin) / "bad_health.json"
            bad_health.write_text('{"status":"degraded"}', encoding="utf-8")
            fallback_env = clean_probe_env()
            fallback_env.pop("BASH_ENV", None)
            fallback_env.pop("ENV", None)
            fallback_env["PATH"] = fake_bin
            res_health = subprocess.run(
                [
                    str(Path(fake_bin) / "bash"),
                    "-c",
                    'source "$1"; check_health_json "$2"',
                    "_",
                    str(PROBE_COMMON_LIB),
                    str(bad_health),
                ],
                env=fallback_env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(res_health.returncode, 0)
            for label, mcp_body in (
                ("missing_tools", '{"jsonrpc":"2.0","id":1,"result":{}}'),
                ("empty_tools", '{"jsonrpc":"2.0","id":1,"result":{"tools":[]}}'),
                ("empty_tools_ws", '{"jsonrpc":"2.0","id":1,"result":{"tools": [ \n ] }}'),
                ("tools_null", '{"jsonrpc":"2.0","id":1,"result":{"tools":null}}'),
                ("tools_object", '{"jsonrpc":"2.0","id":1,"result":{"tools":{}}}'),
            ):
                with self.subTest(mcp_fallback_bad=label):
                    bad_mcp = Path(fake_bin) / f"bad_mcp_{label}.json"
                    bad_mcp.write_text(mcp_body, encoding="utf-8")
                    res_mcp = subprocess.run(
                        [
                            str(Path(fake_bin) / "bash"),
                            "-c",
                            'source "$1"; check_mcp_tools_json "$2"',
                            "_",
                            str(PROBE_COMMON_LIB),
                            str(bad_mcp),
                        ],
                        env=fallback_env,
                        capture_output=True,
                        text=True,
                        check=False,
                    )
                    self.assertNotEqual(res_mcp.returncode, 0, mcp_body)

    def test_require_access_verifies_access_less_request_is_rejected(self) -> None:
        env = clean_probe_env()
        env["API_KEY"] = TEST_SMOKE_KEY
        env["SMOKE_CF_ACCESS_CLIENT_ID"] = TEST_ACCESS_ID
        env["SMOKE_CF_ACCESS_CLIENT_SECRET"] = TEST_ACCESS_SECRET

        # Server enforcing Access rejects Access-less probe with 403 -> PASS 7/7
        stub_enforced, _ = make_smoke_server(require_access=True)
        with stub_enforced:
            res_ok = subprocess.run(
                ["bash", str(SMOKE_SCRIPT), "--url", stub_enforced.url, "--require-access"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res_ok.returncode, 0, f"stdout={res_ok.stdout}\nstderr={res_ok.stderr}")
            self.assertIn("7/7 checks", res_ok.stdout)

        # Server ignoring Access returns 200 without Access headers -> FAIL 7/7
        stub_open, _ = make_smoke_server(require_access=False)
        with stub_open:
            res_bad = subprocess.run(
                ["bash", str(SMOKE_SCRIPT), "--url", stub_open.url, "--require-access"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(res_bad.returncode, 0)
            self.assertIn("FAIL [7/7]", res_bad.stderr)

    def test_json_field_and_parse_dlq_pending(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            sample = Path(tmp) / "sample.json"
            sample.write_text(
                json.dumps(
                    {
                        "status": "ok",
                        "newline_val": "ok\n",
                        "cr_val": "a\rb",
                        "count": 3,
                        "flag": True,
                        "nested": {"x": 1},
                    }
                ),
                encoding="utf-8",
            )
            cases = (
                ("status", "str", 0, "ok\n"),
                ("newline_val", "str", 1, ""),
                ("cr_val", "str", 1, ""),
                ("count", "str", 1, ""),
                ("count", "int", 0, "3\n"),
                ("flag", "int", 1, ""),
                ("flag", "bool", 0, "true\n"),
                ("status", "bool", 1, ""),
                ("nested", "any", 1, ""),
                ("missing", "any", 1, ""),
                ("status", "bogus", 1, ""),
            )
            for field, expected_type, expected_rc, expected_stdout in cases:
                with self.subTest(field=field, expected_type=expected_type):
                    res = subprocess.run(
                        [
                            "bash",
                            "-c",
                            'source "$1"; json_field "$2" "$3" "$4"',
                            "_",
                            str(PROBE_COMMON_LIB),
                            str(sample),
                            field,
                            expected_type,
                        ],
                        capture_output=True,
                        text=True,
                        check=False,
                    )
                    self.assertEqual(res.returncode, expected_rc, res.stderr)
                    if expected_rc == 0:
                        self.assertEqual(res.stdout, expected_stdout)

            for counts_str, expected_dlq in (
                ("episodes=1 entities=2 edges=3 dlq_pending=4", "4\n"),
                ("dlq_pending=unknown", "unknown\n"),
                ("episodes=1 entities=2", ""),
            ):
                with self.subTest(counts=counts_str):
                    res = subprocess.run(
                        [
                            "bash",
                            "-c",
                            'source "$1"; parse_dlq_pending "$2"',
                            "_",
                            str(PROBE_COMMON_LIB),
                            counts_str,
                        ],
                        capture_output=True,
                        text=True,
                        check=False,
                    )
                    self.assertEqual(res.returncode, 0, res.stderr)
                    self.assertEqual(res.stdout, expected_dlq)

    def test_smoke_test_traps_signals_and_cleans_tmpdir(self) -> None:
        script_text = (REPO_ROOT / "scripts" / "smoke-test.sh").read_text(encoding="utf-8")
        self.assertIn("trap 'exit 129' HUP", script_text)
        self.assertIn("trap 'exit 130' INT", script_text)
        self.assertIn("trap 'exit 143' TERM", script_text)
        self.assertIn("trap cleanup EXIT", script_text)


if __name__ == "__main__":
    unittest.main()
