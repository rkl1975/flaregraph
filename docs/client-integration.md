# Connecting Client AI Agents & GitHub Actions to FlareGraph

> **Contributing to the FlareGraph repository?** Read [`AGENTS.md`](../AGENTS.md) (and [`CONTRIBUTING.md`](../CONTRIBUTING.md)) for codebase orientation, verification commands, and deterministic invariants. This guide is for connecting external MCP clients and GitHub Actions workflows to a deployed FlareGraph instance.

This guide shows how to connect local AI coding agents (Antigravity, Claude Code, Cursor, or any Streamable HTTP MCP client) to FlareGraph and automate persistent cross-session memory using:

1. **MCP Client Configuration** (per-tool API keys + Cloudflare Access service token, required for deployed Workers)
2. **Multi-Agent Attribution** (`agent_id` vs per-tool API keys)
3. **Global Agent Instructions** (`AGENTS.md` / `CLAUDE.md`)
4. **Memory Workflow Rule** (`flaregraph-memory.md`)
5. **Automatic Milestone Checkpoint Hook** (`hooks.json` + `flaregraph-checkpoint.py`)
6. **Manual `/remember` Skill** (`skills/remember/SKILL.md`)
7. **GitHub Actions & Cloud Agents** (repo-scoped keys, CI secrets, auto-recording merged PRs)
8. **Onboarding a New Repository** (`register_group`)

---

## 1. Mint Per-Tool API Keys & Configure MCP

Mint a dedicated labeled API key for each agent tool (or teammate) so writes are auditable by key in D1 (`api_keys.label` + `episodes.created_by_key_id`). Deployed Workers require Cloudflare Access, so include `CF-Access-Client-Id` and `CF-Access-Client-Secret` headers on all `curl` calls (only offline local dev with the tracked template can disable Access):

```bash
curl -sS -X POST "https://memory.yourdomain.com/v1/admin/keys" \
  -H "Authorization: Bearer ${BOOTSTRAP_ADMIN_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{
    "tenant_id": "personal",
    "label": "antigravity",
    "scopes": ["read", "write"],
    "allowed_group_ids": null
  }'
```

Repeat with `"label": "claude-code"`, `"label": "cursor"`, or `"label": "ci-bot"` for other clients.

### Antigravity (`~/.gemini/config/mcp_config.json`)

Set permissions to `chmod 600 ~/.gemini/config/mcp_config.json`. Include the `CF-Access-*` headers required by deployed Workers:

```json
{
  "mcpServers": {
    "flaregraph": {
      "serverUrl": "https://memory.yourdomain.com/mcp",
      "headers": {
        "Authorization": "Bearer fg_<key_id>_<secret>",
        "Accept": "application/json, text/event-stream",
        "CF-Access-Client-Id": "<your-cf-access-client-id>",
        "CF-Access-Client-Secret": "<your-cf-access-client-secret>"
      }
    }
  }
}
```

> **Other MCP clients (Claude Code / Cursor):** Use the same endpoint and headers (some clients use `"url"` instead of `"serverUrl"` and `"type": "http"`).

---

## 2. Multi-Agent & Multi-User Pattern

FlareGraph tracks provenance at two levels:

- **API Key (`created_by_key_id` + `api_keys.label`):** Identifies the tool, service, or user (e.g., `antigravity`, `claude-code`, `alice`). Separate tenants (`POST /v1/admin/tenants`) provide hard data isolation between users or teams; multiple keys within one tenant share the same graph.
- **Per-Session Agent ID (`agent_id`):** When multiple concurrent sessions or subagents share one tool key (such as parallel Antigravity conversations or subagents), each agent passes a unique `agent_id` on `add_memory` / `POST /v1/episodes`, for example:
  - `antigravity:<conversation-id>`
  - `antigravity:<role>:<conversation-id>`
  - `claude-code:<session-id>`

---

## 3. Global Agent Instructions (`AGENTS.md` / `CLAUDE.md`)

Add a short always-on block to your global agent instructions (for example `~/.gemini/AGENTS.md` or `~/.claude/CLAUDE.md`) so every session recalls prior context and saves durable decisions immediately:

```markdown
## Persistent Memory (FlareGraph)
- Before starting substantive project work, query `flaregraph` (`search_nodes` and `search_memory_facts` scoped to `["<repo-name>", "personal"]`).
- Save durable decisions, user preferences, config/infra changes, and completed milestones to `flaregraph` (`add_memory` or `add_triplet`) **immediately as they happen** (never wait until the end of a session). Always pass `agent_id` (e.g., `antigravity:<conversation-id>`), follow `~/.gemini/config/rules/flaregraph-memory.md` for `group_id` and formatting rules, and never store secrets or raw logs.
```

---

## 4. Detailed Memory Rule (`~/.gemini/config/rules/flaregraph-memory.md`)

Place a conditional rule file at `~/.gemini/config/rules/flaregraph-memory.md` so agents follow consistent `group_id` naming, episode formatting, and secret-hygiene standards:

```markdown
---
description: "FlareGraph temporal knowledge graph memory workflow and data formatting standard. Apply whenever starting substantive work on a repository/project, making architectural or tooling decisions, learning user preferences, or reading/writing memories via the `flaregraph` MCP server."
trigger: model_decision
---

# FlareGraph Memory Workflow & Formatting Standard

Use the `flaregraph` MCP server as persistent cross-session memory.

## 1. Recall Before Substantive Work
- At the start of non-trivial project work, planning, or debugging, query the graph first:
  - Call `search_nodes` for relevant entities (projects, services, preferences, people, tools).
  - Call `search_memory_facts` for relationships, past decisions, and active facts (`only_active: true` by default).
- Scope `group_ids` to `["<repo-name>", "personal"]` in a repository, or `["personal"]` for general tasks.
- Skip lookup for trivial one-off questions or purely self-contained edits.

## 2. Save Immediately When It Happens
- Call `add_memory` (or `add_triplet`) **in the same turn** whenever a durable decision is finalized, a preference is stated, or a meaningful milestone is completed.
- **Store:**
  - Architectural, design, schema, and tooling decisions (including *why*).
  - Merged PRs and milestone commits (features, infra changes, root-cause bug fixes).
  - CI/CD pipeline changes (workflows, lint/test gates, deploy triggers, runner constraints).
  - Durable user preferences, workflows, and conventions.
  - Project infrastructure, deployments, recurring gotchas, and runbook procedures.
  - Status updates that supersede earlier facts (enabling temporal edge invalidation).
- **Never store:**
  - Secrets, API keys, passwords, bearer tokens, service token secrets, or sensitive PII.
  - Raw terminal output, stack traces, build logs, or full file dumps.
  - Draft/open PRs, routine typo/formatting/WIP commits, or ephemeral debugging steps.

## 3. Standardize `group_id`
- `personal`: Cross-project preferences, workflow rules, and general facts.
- `<repo-name>`: Lowercase kebab-case repository name (e.g., `flaregraph`, `my-service`).
- Check `list_groups` (or `get_status.registered_groups`) before writing to a new project.
- Only call `register_group` when onboarding a genuinely new repository; never use it to bypass a typo error.

## 4. Format `add_memory` Payloads Cleanly
- **`name`:** Short, specific title with scope (e.g., `"my-service: Queue ingest pipeline"`).
- **`source`:** `"text"` (default), `"json"` (structured configs/inventories), or `"message"` (`Speaker: statement`).
- **`episode_body`:** 2 to 6 self-contained sentences using explicit entity names (no vague pronouns like "it") and explicit change dates/transitions so temporal invalidation supersedes old edges.
- **`source_description`:** Brief provenance tag (e.g., `"antigravity-session"`, `"claude-code"`, `"adr"`).
- **`agent_id`:** Unique per-session identifier (e.g., `"antigravity:<conversation-id>"`).
- **`saga` (optional):** Workstream slug linking multi-step milestones.

## 5. `add_triplet` vs `add_memory`
- Use `add_triplet` for simple, deterministic `source -> relation -> target` facts that do not need LLM extraction.
- Use `add_memory` for multi-fact decisions, context-rich updates, or anything requiring entity resolution and contradiction checks.
```

---

## 5. Automatic Milestone Checkpoint Hook

To prevent agents from forgetting to save major milestones (commits, PR merges, D1 migrations, Worker deploys), configure a lightweight `PostToolUse` + `Stop` hook.

### Hook Script (`~/.gemini/config/hooks/flaregraph-checkpoint.py`)

Create the script and mark it executable (`chmod +x ~/.gemini/config/hooks/flaregraph-checkpoint.py`):

```python
#!/usr/bin/env python3
"""Lifecycle hook reminding the agent to save milestones to FlareGraph."""

import json
import os
import re
import sys

MILESTONE_CMD_RE = re.compile(
    r"\b(git\s+commit|gh\s+pr\s+merge|wrangler\s+deploy|wrangler\s+d1\s+migrations\s+apply)\b"
)


def marker_path(conversation_id: str) -> str:
    safe_id = re.sub(r"[^a-zA-Z0-9_-]", "_", conversation_id or "default")
    return f"/tmp/flaregraph-pending-{safe_id}"


def main() -> None:
    try:
        raw = sys.stdin.read().strip()
        payload = json.loads(raw) if raw else {}
    except Exception:
        print("{}")
        return

    event = payload.get("hookEventName", "")
    conv_id = str(payload.get("conversationId") or "default")
    marker = marker_path(conv_id)

    if event == "PostToolUse":
        tool_call = payload.get("toolCall") or {}
        tool_name = str(tool_call.get("name") or "")
        args = tool_call.get("args") or {}

        if tool_name == "run_command" and not payload.get("error"):
            cmd = str(args.get("CommandLine") or "")
            if MILESTONE_CMD_RE.search(cmd):
                try:
                    with open(marker, "w", encoding="utf-8") as f:
                        f.write(cmd[:200])
                except OSError:
                    pass
        elif tool_name == "call_mcp_tool" and not payload.get("error"):
            if args.get("ServerName") == "flaregraph" and args.get("ToolName") in (
                "add_memory",
                "add_triplet",
            ):
                try:
                    os.remove(marker)
                except FileNotFoundError:
                    pass

        print("{}")
        return

    if event == "Stop":
        reason = payload.get("terminationReason", "")
        continuation = bool(payload.get("continuationActive", False))
        if reason == "NO_TOOL_CALL" and not continuation and os.path.exists(marker):
            try:
                os.remove(marker)
            except FileNotFoundError:
                pass
            print(
                json.dumps(
                    {
                        "decision": "continue",
                        "reason": (
                            "You ran a commit, PR merge, migration, or deploy in this turn "
                            "without saving to FlareGraph. If this was a meaningful milestone, "
                            "architecture, CI/CD, or infra change, call flaregraph add_memory "
                            "(or add_triplet) now; if it was routine (typo/formatting/WIP), "
                            "briefly finish without saving."
                        ),
                    }
                )
            )
            return

    print("{}")


if __name__ == "__main__":
    main()
```

### Hook Registration (`~/.gemini/config/hooks.json`)

```json
{
  "flaregraph-checkpoint": {
    "PostToolUse": [
      {
        "matcher": "run_command|call_mcp_tool",
        "hooks": [
          {
            "type": "command",
            "command": "python3 ./hooks/flaregraph-checkpoint.py",
            "timeout": 5
          }
        ]
      }
    ],
    "Stop": [
      {
        "type": "command",
        "command": "python3 ./hooks/flaregraph-checkpoint.py",
        "timeout": 5
      }
    ]
  }
}
```

**How it works:**
- When `run_command` succeeds with `git commit`, `gh pr merge`, `wrangler deploy`, or `wrangler d1 migrations apply`, the hook writes a per-conversation marker in `/tmp/`.
- If the agent calls `flaregraph` `add_memory` or `add_triplet` before finishing, the marker is cleared and the hook stays silent.
- If the turn ends without saving, the `Stop` hook clears the marker (preventing loops) and triggers one reminder turn.

---

## 6. Manual `/remember` Skill (`~/.gemini/config/skills/remember/SKILL.md`)

Create `~/.gemini/config/skills/remember/SKILL.md` so you can manually checkpoint, recall, inspect status, or register new repositories on demand:

```markdown
---
name: remember
description: "Save durable decisions, preferences, milestones, or project facts to FlareGraph immediately, recall prior context for the active repository, or register a new project group_id. Trigger when the user invokes /remember or asks to checkpoint, remember, recall, or inspect FlareGraph memory."
---

# Remember (FlareGraph Memory Skill)

Use the `flaregraph` MCP server to checkpoint, recall, or manage persistent cross-session memory. Always follow `~/.gemini/config/rules/flaregraph-memory.md` for `group_id`, formatting, and secret-safety rules.

## Modes

- **Checkpoint (default: `/remember` or `/remember <note>`):** Distill 2-6 self-contained sentences with explicit entity names and no secrets, then call `add_memory` (or `add_triplet`) with `agent_id` and confirm with `group_id` + `episode_uuid`.
- **Recall (`/remember recall <query>`):** Call `search_nodes` and `search_memory_facts` (`only_active: true`) scoped to `["<repo-name>", "personal"]`.
- **Status (`/remember status`):** Call `get_status` and report counts, `registered_groups`, and active AI models.
- **Register (`/remember register <group_id>`):** Call `register_group` with the lowercase kebab-case `group_id` and a brief description.
```

---

## 7. GitHub Actions & Cloud Agents

Because FlareGraph runs on Cloudflare's global edge with a **stateless** `POST /mcp` endpoint and a matching REST API (`/v1/*`), GitHub Actions and cloud agents (Cloudflare Workers, remote sandboxes, serverless jobs) connect without tunnels or persistent sockets.

### Step 1: Register the Repository's `group_id`
If your tenant uses the `groups` registry, register the lowercase repository name first so CI writes are not rejected with `400 unknown_group`:

```bash
curl -sS -X POST "https://memory.yourdomain.com/v1/groups" \
  -H "Authorization: Bearer ${ADMIN_API_KEY}" \
  -H "Content-Type: application/json" \
  -d '{"group_id":"my-repo","description":"My repository memory"}'
```

### Step 2: Mint a Repo-Scoped API Key
Create a least-privilege key locked to that single repository via `allowed_group_ids`:

```bash
curl -sS -X POST "https://memory.yourdomain.com/v1/admin/keys" \
  -H "Authorization: Bearer ${BOOTSTRAP_ADMIN_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{
    "tenant_id": "personal",
    "label": "github-actions-my-repo",
    "scopes": ["read", "write"],
    "allowed_group_ids": ["my-repo"]
  }'
```

### Step 3: Add GitHub Actions Secrets
In your GitHub repository, go to **Settings -> Secrets and variables -> Actions -> New repository secret** (or use `gh secret set`) and add:

- `FLAREGRAPH_URL` (e.g., `https://memory.yourdomain.com`)
- `FLAREGRAPH_API_KEY` (the `fg_...` key from Step 2)
- `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` (required for all deployed Workers)

```bash
gh secret set FLAREGRAPH_URL --body "https://memory.yourdomain.com"
gh secret set FLAREGRAPH_API_KEY --body "fg_<key_id>_<secret>"
gh secret set CF_ACCESS_CLIENT_ID --body "<your-cf-access-client-id>"
gh secret set CF_ACCESS_CLIENT_SECRET --body "<your-cf-access-client-secret>"
```

### Step 4: Add the Workflow File
Create `.github/workflows/flaregraph-pr-memory.yml` to automatically record merged PRs into the repo's `group_id` (include the two `CF-Access-*` headers, required by deployed Workers):

```yaml
name: Record Merged PR to FlareGraph

on:
  pull_request:
    types: [closed]
    branches: [main]

jobs:
  record-memory:
    if: github.event.pull_request.merged == true
    runs-on: ubuntu-latest
    steps:
      - name: Send merged PR summary to FlareGraph
        env:
          FLAREGRAPH_URL: ${{ secrets.FLAREGRAPH_URL }}
          FLAREGRAPH_API_KEY: ${{ secrets.FLAREGRAPH_API_KEY }}
          CF_ACCESS_CLIENT_ID: ${{ secrets.CF_ACCESS_CLIENT_ID }}
          CF_ACCESS_CLIENT_SECRET: ${{ secrets.CF_ACCESS_CLIENT_SECRET }}
          REPO_NAME: ${{ github.event.repository.name }}
          PR_NUMBER: ${{ github.event.pull_request.number }}
          PR_TITLE: ${{ github.event.pull_request.title }}
          PR_URL: ${{ github.event.pull_request.html_url }}
          PR_AUTHOR: ${{ github.event.pull_request.user.login }}
          RUN_ID: ${{ github.run_id }}
        run: |
          PAYLOAD=$(jq -n \
            --arg name "${REPO_NAME}: Merged PR #${PR_NUMBER} - ${PR_TITLE}" \
            --arg body "In repository ${REPO_NAME}, PR #${PR_NUMBER} (${PR_TITLE}) authored by ${PR_AUTHOR} was merged to main (${PR_URL})." \
            --arg group_id "$(echo "${REPO_NAME}" | tr '[:upper:]' '[:lower:]')" \
            --arg agent_id "github-actions:${RUN_ID}" \
            '{
              name: $name,
              episode_body: $body,
              group_id: $group_id,
              source: "text",
              source_description: "github-actions-pr-merge",
              agent_id: $agent_id
            }')

          curl -fsS -X POST "${FLAREGRAPH_URL}/v1/episodes" \
            -H "Authorization: Bearer ${FLAREGRAPH_API_KEY}" \
            -H "CF-Access-Client-Id: ${CF_ACCESS_CLIENT_ID}" \
            -H "CF-Access-Client-Secret: ${CF_ACCESS_CLIENT_SECRET}" \
            -H "Content-Type: application/json" \
            -d "${PAYLOAD}"
```

Any cloud worker or sandbox can call the same `POST /v1/episodes` (or `POST /v1/episodes/batch` / `POST /mcp`) endpoint using the same headers.

---

## 8. Onboarding a New Repository

1. Register the repo's canonical `group_id` (via `/remember register my-new-repo` or `POST /v1/groups`).
2. Verify with `get_status` that `my-new-repo` appears in `registered_groups`.
3. Any agent working in `my-new-repo` will now automatically recall `["my-new-repo", "personal"]` and save milestones under `my-new-repo`.
