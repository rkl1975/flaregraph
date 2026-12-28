"""Shared fixtures and HTTP stub helpers for Python tooling unittest suites."""

from __future__ import annotations

import hashlib
from http.server import BaseHTTPRequestHandler, HTTPServer
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import threading
from types import ModuleType
from typing import Any
import unittest


REPO_ROOT = Path(__file__).resolve().parents[3]
SCRIPTS_DIR = REPO_ROOT / "scripts"

VALID_SHA = "3d3c42e5aac5ba805825da76410c181273ba90b1"
PROD_UUID = "11111111-2222-4333-8444-555555555555"
STAGING_UUID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"

PROXY_ENV_KEYS = frozenset(
    {"HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"}
)


def load_script_module(name: str, path: Path) -> ModuleType:
    """Import a standalone Python script by absolute path."""
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


LINT = load_script_module("lint_invariants", SCRIPTS_DIR / "lint-invariants.py")


def make_ratelimits(first_namespace_id: int) -> list[dict[str, Any]]:
    return [
        {
            "name": "ANON_RATE_LIMITER",
            "namespace_id": str(first_namespace_id),
            "simple": {"limit": 600, "period": 60},
        },
        {
            "name": "TENANT_RATE_LIMITER",
            "namespace_id": str(first_namespace_id + 1),
            "simple": {"limit": 300, "period": 60},
        },
    ]


def make_valid_wrangler() -> dict[str, Any]:
    vars_block = {
        "DEFAULT_EXTRACTION_PROVIDER": "gemini",
        "TENANT_DAILY_AI_CALL_LIMIT": "5000",
        "TENANT_DAILY_WORKFLOW_LIMIT": "2000",
        "CF_ACCESS_ENABLED": "false",
        "CF_ACCESS_TEAM_DOMAIN": "",
        "CF_ACCESS_AUD": "",
    }
    return {
        "name": "flaregraph",
        "main": "src/index.ts",
        "workers_dev": False,
        "vars": dict(vars_block),
        "ratelimits": make_ratelimits(1001),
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
                "workers_dev": False,
                "preview_urls": False,
                "vars": dict(vars_block),
                "ratelimits": make_ratelimits(2001),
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
        '    workflows: ["CI"]\n'
        "    types: [completed]\n"
        "    branches: [staging, main]\n"
        "  workflow_dispatch:\n"
        "permissions:\n"
        "  contents: read\n"
        "jobs:\n"
        "  deploy:\n"
        "    if: >-\n"
        "      (github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main') || (\n"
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
        "        with:\n"
        "          persist-credentials: false\n"
        "      - run: gh api \"repos/${GITHUB_REPOSITORY}/git/ref/heads/main\" --jq '.object.sha'\n"
    )


def make_valid_local_wrangler() -> dict[str, Any]:
    """Return a deployable wrangler.local.jsonc fixture with Access enforced on prod and staging."""
    cfg = make_valid_wrangler()
    cfg["preview_urls"] = False
    cfg["d1_databases"][0]["database_id"] = PROD_UUID
    cfg["env"]["staging"]["d1_databases"][0]["database_id"] = STAGING_UUID
    for section in (cfg, cfg["env"]["staging"]):
        section["vars"]["CF_ACCESS_ENABLED"] = "true"
        section["vars"]["CF_ACCESS_AUD"] = "aud-123"
        section["vars"]["CF_ACCESS_TEAM_DOMAIN"] = "team.cloudflareaccess.com"
    return cfg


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


class DiffBaseTestCase(unittest.TestCase):
    """TestCase base that isolates FG_DIFF_BASE and FG_REQUIRE_DIFF_BASE."""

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


def clean_probe_env() -> dict[str, str]:
    """Return a clean environment for offline shell probe scripts against 127.0.0.1."""
    env = {
        k: v
        for k, v in os.environ.items()
        if k not in PROXY_ENV_KEYS and "ACCESS_CLIENT" not in k and k != "API_KEY"
    }
    env["NO_PROXY"] = "127.0.0.1,localhost"
    env["no_proxy"] = "127.0.0.1,localhost"
    return env


def send_json(
    handler: BaseHTTPRequestHandler,
    code: int,
    body: dict[str, object],
    extra_headers: dict[str, str] | None = None,
) -> None:
    raw = json.dumps(body).encode("utf-8")
    handler.send_response(code)
    handler.send_header("Content-Type", "application/json")
    handler.send_header("Content-Length", str(len(raw)))
    for k, v in (extra_headers or {}).items():
        handler.send_header(k, v)
    handler.end_headers()
    handler.wfile.write(raw)


def send_raw(
    handler: BaseHTTPRequestHandler,
    code: int,
    content_type: str,
    text: str,
    extra_headers: dict[str, str] | None = None,
) -> None:
    raw = text.encode("utf-8")
    handler.send_response(code)
    handler.send_header("Content-Type", content_type)
    handler.send_header("Content-Length", str(len(raw)))
    for k, v in (extra_headers or {}).items():
        handler.send_header(k, v)
    handler.end_headers()
    handler.wfile.write(raw)


class LocalHttpStubServer:
    """Context manager running an ephemeral 127.0.0.1 HTTPServer in a daemon thread."""

    def __init__(self, handler_cls: type[BaseHTTPRequestHandler]) -> None:
        self._server = HTTPServer(("127.0.0.1", 0), handler_cls)
        self.url = f"http://127.0.0.1:{self._server.server_port}"
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)

    def __enter__(self) -> "LocalHttpStubServer":
        self._thread.start()
        return self

    def __exit__(self, *args: object) -> None:
        self._server.shutdown()
        self._server.server_close()
