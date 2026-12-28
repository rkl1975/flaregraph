# Runbook 03: Cloudflare Day-2 Operations, Zero Trust & Troubleshooting

This runbook covers **Day-2 production operations** for `flaregraph` on Cloudflare: account pinning in gitignored `wrangler.local.jsonc`, shared-account token blast radius, Vectorize metadata index checks, mandatory Zero Trust Access with `/health` bypass, Worker rate limits and tenant budgets, token rotation, live log correlation, and D1 DLQ replay.

> **Day-1 provisioning:** To create D1 databases, Vectorize indexes, Queues, initial secrets, `wrangler.local.jsonc`, tenants, scoped keys, and GitHub Actions CI environments from scratch, start with [`docs/runbooks/01-setup.md`](01-setup.md).

---

## 1. Account Pinning & Shared-Account Blast Radius

All real Cloudflare identifiers (`account_id`, D1 `database_id`, custom `routes`, and Cloudflare Access `CF_ACCESS_AUD` / `CF_ACCESS_TEAM_DOMAIN`) live **exclusively in gitignored `wrangler.local.jsonc`**. Never commit them to tracked `wrangler.jsonc`.

### Pinning the Target Account Locally

If your local Wrangler CLI is logged into multiple Cloudflare accounts, always verify and pin the target account before running operational commands:

1. List connected accounts and inspect the target `Account ID`:
   ```bash
   npx wrangler whoami
   ```
2. Pin `"account_id": "<YOUR_CLOUDFLARE_ACCOUNT_ID>"` in `wrangler.local.jsonc` (and export `CLOUDFLARE_ACCOUNT_ID` in your shell when running account-level CLI commands):
   ```bash
   export CLOUDFLARE_ACCOUNT_ID="<YOUR_CLOUDFLARE_ACCOUNT_ID>"
   ```
3. Pass `-c wrangler.local.jsonc` to every operational Wrangler command (or use `npm run deploy:local`). Offline verification uses `npm run verify` / `npm test`. Because `npm run dev:local` passes `--env=""` (targeting production `flaregraph-vec`), interactive remote `wrangler dev` MUST target `--env staging` (`flaregraph-vec-staging`) or a dedicated dev index, never `--env=""` production `flaregraph-vec`. When updating binding types, always run `npm run types` (so you do not regenerate the 17k-line runtime types file).

### Shared-Account Staging vs. Production Token Blast Radius

`flaregraph` commonly runs both `flaregraph-staging` and `flaregraph` (production) under a single Cloudflare Workers Paid ($5/month) account. Keep the following operational trade-off in mind:

- **Account-level permission overlap:** Cloudflare Workers, D1, Vectorize, and Queues API tokens are primarily scoped at the account level. If `staging` and `production` share one `CLOUDFLARE_ACCOUNT_ID`, a `staging` `CLOUDFLARE_API_TOKEN` with Workers/D1/Vectorize write permissions can still target production resources if misconfigured or compromised.
- **Mitigations in CI & GitHub Environments (see [`docs/runbooks/01-setup.md`](01-setup.md#pass-4-github-actions-ci-deploy-configuration)):**
  - Store `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `WRANGLER_LOCAL_JSONC`, `SMOKE_TEST_API_KEY`, `SMOKE_CF_ACCESS_CLIENT_ID`, and `SMOKE_CF_ACCESS_CLIENT_SECRET` strictly as **environment-scoped secrets** (delete any repo-level copies), alongside environment-scoped `vars.WORKER_URL` and `vars.SMOKE_ACCESS_REQUIRED`.
  - Restrict the `staging` GitHub Environment to `staging` and `main`; restrict `production` to `main` **plus** a required reviewer.
  - Use a dedicated least-privilege `fg_` `read` key (`scopes: ["read"]`, `allowed_group_ids: ["smoke"]`) for `SMOKE_TEST_API_KEY` (never `BOOTSTRAP_ADMIN_TOKEN`). Because `dlq_pending` is group-scoped, use a separate read-only key with `allowed_group_ids: null` if you need tenant-wide DLQ backlog monitoring (`scripts/heartbeat.sh --max-dlq 0`).
- **Hard isolation option:** For strict blast-radius separation (e.g., team or customer-facing deployments), provision staging and production in **separate Cloudflare accounts** with distinct `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` credentials per GitHub Environment.

---

## 2. Vectorize Metadata Index Checks

`flaregraph` filters every Vectorize query by `tenant_id`, `group_id`, and `kind`. Vectorize requires these three string metadata indexes to exist **before** vectors are upserted; vectors written prior to index creation will not match filtered queries until re-embedded (`POST /v1/admin/reembed`).

Verify active metadata indexes on production and staging:

```bash
# Production
npx wrangler vectorize list-metadata-index flaregraph-vec -c wrangler.local.jsonc

# Staging
npx wrangler vectorize list-metadata-index flaregraph-vec-staging -c wrangler.local.jsonc
```

Confirm all three properties appear with type `string`:
- `tenant_id` (`string`)
- `group_id` (`string`)
- `kind` (`string`)

If semantic search returns empty results despite non-zero `vector_count` in `GET /v1/status`, verify these three metadata indexes first. If any index was created after initial ingestion, enable `FEATURE_BULK_REEMBED: "true"` in `wrangler.local.jsonc` temporarily and run the two-phase `POST /v1/admin/reembed` workflow.

---

## 3. Zero Trust Access `/health` Bypass & WAF Guardrails

### Custom Domain, `workers_dev: false` & Access `/health` Bypass

Cloudflare Access is mandatory for both production and `env.staging` (no opt-out; `npm run invariants` rejects a `wrangler.local.jsonc` where either environment has `CF_ACCESS_ENABLED` other than `"true"`, empty Access values, `workers_dev: true`, or `preview_urls: true`). Staging gets its own non-overlapping custom route and Access application. To prevent callers from bypassing your zone WAF or Cloudflare Access via `*.workers.dev`:

1. In gitignored `wrangler.local.jsonc`, disable `workers_dev` and `preview_urls` and attach your custom domain route (repeat under `env.staging` with the staging hostname):
   ```jsonc
   "workers_dev": false,
   "preview_urls": false,
   "routes": [
     { "pattern": "flaregraph.yourdomain.com", "custom_domain": true }
   ]
   ```
2. In **Cloudflare Zero Trust -> Access -> Applications**:
   - Maintain a **Self-hosted** application for `flaregraph.yourdomain.com` with a **Service Auth** policy allowing your Cloudflare Access **Service Token** (`CF-Access-Client-Id` / `CF-Access-Client-Secret`) for MCP clients, scripts, and CI probes.
   - Maintain a separate **Bypass** application specifically for `flaregraph.yourdomain.com/health` so post-deploy liveness checks (`/health` returns only `{"status":"ok"}`) succeed without triggering automatic `wrangler rollback`.
3. Set the Access vars in `wrangler.local.jsonc` for top-level production **and** `env.staging` (each with its own application AUD):
   ```jsonc
   "CF_ACCESS_ENABLED": "true",
   "CF_ACCESS_TEAM_DOMAIN": "<team>.cloudflareaccess.com",
   "CF_ACCESS_AUD": "<APPLICATION_AUD_TAG>"
   ```
4. Validate invariants (verifies `CF_ACCESS_ENABLED: "true"`, non-empty Access values, `workers_dev: false`, and `preview_urls: false` for both environments) and redeploy (`--env=""` explicitly targets top-level production because `env.staging` is defined in the same Wrangler config):
   ```bash
   npm run invariants
   npm run deploy:local
   # Equivalent: npx wrangler deploy -c wrangler.local.jsonc --env=""
   ```
5. Confirm liveness and security headers on `/health`:
   ```bash
   curl -i https://flaregraph.yourdomain.com/health
   ```
   Expected: `200 {"status":"ok"}` with `Strict-Transport-Security`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, and `Cache-Control: no-store`.

### Worker Rate Limits, Tenant Budgets & AI Spend Guardrails

The Worker enforces limits itself, so no WAF rule is required for correctness:

- **`ANON_RATE_LIMITER`** (Workers Rate Limiting binding, 600 req / 60 s): every `/v1/*` and `/mcp` request per `CF-Connecting-IP`, checked before authentication so invalid-key floods are throttled before D1 key lookups.
- **`TENANT_RATE_LIMITER`** (300 req / 60 s): every authenticated request per tenant API key.
- **Tenant daily budgets** (UTC day, D1 `tenant_usage_counters`): `TENANT_DAILY_AI_CALL_LIMIT` (default `5000`) covers AI MCP tools (`search_memory_facts`, `search_nodes`, `summarize_saga`), `POST /v1/search/facts`, `POST /v1/search/nodes`, and `POST /v1/sagas/:name/summarize`; `TENANT_DAILY_WORKFLOW_LIMIT` (default `2000`) covers state-changing MCP tools and matched state-changing `/v1/*` routes, with `POST /v1/episodes/batch` charged 100 units. Unknown routes are uncharged and client-side 4xx rejections are refunded. Bootstrap is exempt from budgets.
- Limiters return `429 rate_limited` (`Retry-After: 60`); exhausted budgets return `429 tenant_budget_exceeded` with `Retry-After` until the next UTC midnight. Tune limits in `wrangler.jsonc` (`ratelimits[].simple`) and the `TENANT_DAILY_*` vars, keeping top-level, `env.staging`, and `wrangler.local.jsonc` in parity (enforced by `npm run invariants`). Staging `namespace_id` values must differ from production.
- Inspect a tenant's current usage: `npx wrangler d1 execute flaregraph-db --remote -c wrangler.local.jsonc --command "SELECT metric, used FROM tenant_usage_counters WHERE tenant_id = '<tenant>' ORDER BY window_start DESC LIMIT 2"`.
- Query embeddings are not cached; repeated searches each count against `TENANT_DAILY_AI_CALL_LIMIT`.
- Still set a monthly budget alert and hard cap in your Google Cloud / Gemini API billing console (or monitor Cloudflare Workers AI Neuron usage against the 10,000 Neurons/day free allowance if running Workers AI mode). Optional zone WAF rate limiting rules remain useful defense in depth on the custom domain.

---

## 4. Rotating & Revoking Tokens

All commands below target `-c wrangler.local.jsonc` (append `--env staging` when rotating staging secrets, or `--env=""` on production `wrangler secret` commands to silence Wrangler's multi-environment warning) and assume `CLOUDFLARE_ACCOUNT_ID` is pinned in `wrangler.local.jsonc` or exported in your shell.

- **`BOOTSTRAP_ADMIN_TOKEN` (safe to rotate anytime):**
  ```bash
  openssl rand -base64 32 | npx wrangler secret put BOOTSTRAP_ADMIN_TOKEN -c wrangler.local.jsonc
  ```
  *(Optional, single-tenant)* Once tenant keys are minted, you may remove `BOOTSTRAP_ADMIN_TOKEN` via `npx wrangler secret delete BOOTSTRAP_ADMIN_TOKEN -c wrangler.local.jsonc` until you need to provision another tenant.

- **Tenant MCP, Admin & CI Smoke `fg_...` API keys:**
  Mint a replacement key first (include `CF-Access-Client-Id` and `CF-Access-Client-Secret` headers when Cloudflare Access is enabled):
  ```bash
  curl -fsS -X POST "https://flaregraph.yourdomain.com/v1/admin/keys" \
    -H "CF-Access-Client-Id: ${CF_ACCESS_CLIENT_ID}" \
    -H "CF-Access-Client-Secret: ${CF_ACCESS_CLIENT_SECRET}" \
    -H "Authorization: Bearer ${BOOTSTRAP_ADMIN_TOKEN}" \
    -H "Content-Type: application/json" \
    -d '{"tenant_id":"personal","label":"mcp-agent-rotated","scopes":["read","write"],"allowed_group_ids":null}'
  ```
  For rotating `SMOKE_TEST_API_KEY`, mint a replacement with `"scopes": ["read"], "allowed_group_ids": ["smoke"]`, update the environment-scoped GitHub secret, and then revoke the old key.

  Revoke an old key once clients and CI environments are updated (two-phase `dry_run` -> `confirm_token`):
  ```bash
  # Step 1: Dry run to mint a single-use confirm_token
  CONFIRM_TOKEN=$(curl -fsS -X POST "https://flaregraph.yourdomain.com/v1/admin/keys/<KEY_ID>/revoke?dry_run=true" \
    -H "CF-Access-Client-Id: ${CF_ACCESS_CLIENT_ID}" \
    -H "CF-Access-Client-Secret: ${CF_ACCESS_CLIENT_SECRET}" \
    -H "Authorization: Bearer ${ADMIN_KEY}" | jq -r '.confirm_token')

  # Step 2: Confirm revocation
  curl -fsS -X POST "https://flaregraph.yourdomain.com/v1/admin/keys/<KEY_ID>/revoke" \
    -H "CF-Access-Client-Id: ${CF_ACCESS_CLIENT_ID}" \
    -H "CF-Access-Client-Secret: ${CF_ACCESS_CLIENT_SECRET}" \
    -H "Authorization: Bearer ${ADMIN_KEY}" \
    -H "X-Confirm-Token: ${CONFIRM_TOKEN}"
  ```

- **Cloudflare Access Service Token (`CF-Access-Client-Id` / `CF-Access-Client-Secret`):**
  In **Cloudflare Zero Trust -> Access -> Service Auth -> Service Tokens**, click **Refresh** on your existing token to extend its expiry, or create a new Service Token, attach it to your Access policy, update your MCP client headers and environment-scoped `SMOKE_CF_ACCESS_CLIENT_*` GitHub secrets, and revoke the old token.

- **`CONFIRM_TOKEN_SECRET` (safe to rotate anytime):**
  ```bash
  openssl rand -base64 32 | npx wrangler secret put CONFIRM_TOKEN_SECRET -c wrangler.local.jsonc
  ```
  Only invalidates in-flight 10-minute `dry_run` confirmation tokens.

- **`API_KEY_PEPPER` (do not rotate casually):**
  Rotating `API_KEY_PEPPER` invalidates every existing `fg_...` API key hash stored in D1. If you rotate it intentionally, mint fresh `fg_...` keys afterward using `BOOTSTRAP_ADMIN_TOKEN` and update all MCP clients and environment-scoped `SMOKE_TEST_API_KEY` secrets.

---

## 5. Observability, Log Correlation & DLQ Replay

### Live Tail (`wrangler tail`)

Stream live structured JSON logs directly in your terminal:

```bash
# Production
npx wrangler tail -c wrangler.local.jsonc --format pretty

# Staging
npx wrangler tail --env staging -c wrangler.local.jsonc --format pretty
```

### Correlating Requests with `X-Request-Id`

- Every `/v1/*` and `/mcp` response includes an `X-Request-Id` header (pass your own `X-Request-Id` header or copy the generated UUID from the response).
- Search Cloudflare Dashboard -> **Workers & Pages -> `flaregraph` -> Observability -> Logs** by `request_id` to inspect the `http_request_completed` log (`method`, `path`, `status`, `duration_ms`, `tenant_id`, `key_id`) and any redacted error or fallback warning.
- `observability.logs.head_sampling_rate` is `1` (100% structured logs in both environments); `observability.traces.head_sampling_rate` is `0.1` (10%) in production and `1` (100%) in staging.

### Inspecting & Replaying Failed Ingestion Workflows (DLQ)

When `AddEpisodeWorkflow` hits an unrecoverable error, it persists a redacted failure record in D1 `ingestion_dlq`:

```bash
# List pending DLQ entries
curl -fsS "https://flaregraph.yourdomain.com/v1/admin/dlq" \
  -H "CF-Access-Client-Id: ${CF_ACCESS_CLIENT_ID}" \
  -H "CF-Access-Client-Secret: ${CF_ACCESS_CLIENT_SECRET}" \
  -H "Authorization: Bearer ${ADMIN_KEY}"

# Replay a specific DLQ entry after fixing the root cause
curl -fsS -X POST "https://flaregraph.yourdomain.com/v1/admin/dlq/${DLQ_ID}/replay" \
  -H "CF-Access-Client-Id: ${CF_ACCESS_CLIENT_ID}" \
  -H "CF-Access-Client-Secret: ${CF_ACCESS_CLIENT_SECRET}" \
  -H "Authorization: Bearer ${ADMIN_KEY}"
```

*(Omit the `CF-Access-Client-*` headers only for offline local development with the tracked template, where `CF_ACCESS_ENABLED` is `"false"`; every deployed environment requires them.)*

### Common Error Codes

| Status | Error Code | Likely Cause & Fix |
| :--- | :--- | :--- |
| `400` | `unknown_group` | Target `group_id` is not registered in D1 `groups`. Register it via `POST /v1/groups` or MCP `register_group`, or use one of the valid groups returned in the error response. |
| `400` | `secret_detected` | Ingestion payload matched a credential pattern (`fg_`, `AIza`, `sk-`, `ghp_`, PEM key, `Bearer`). Redact the secret before retrying. |
| `401` | `cf_access_unauthorized` | Missing/expired `Cf-Access-Jwt-Assertion` or wrong `CF_ACCESS_AUD` / `CF_ACCESS_TEAM_DOMAIN` in `wrangler.local.jsonc`. |
| `403` | `feature_disabled` | Calling `/v1/admin/reembed` while `FEATURE_BULK_REEMBED` is `"false"`. |
| `403` | `confirm_token_required` | Call with `dry_run=true` first, then resubmit with `confirm_token` / `X-Confirm-Token`. |
| `429` | `rate_limited` | Per-IP or per-key Workers Rate Limiting binding denied the request. Back off for `Retry-After` seconds. |
| `429` | `tenant_budget_exceeded` | Tenant daily `ai_calls` or `workflows` budget is exhausted. Wait for the UTC day reset (`Retry-After`) or raise `TENANT_DAILY_AI_CALL_LIMIT` / `TENANT_DAILY_WORKFLOW_LIMIT`. |
| `502` | `provider_request_failed` | Upstream Gemini/OpenAI/Jev/compat error. Search Cloudflare Logs by `X-Request-Id` for the redacted server-side `AI provider error` entry. |
| `503` | `server_misconfigured` | Missing `DB`, `VECTORIZE`, `CONFIRM_TOKEN_SECRET`, `API_KEY_PEPPER`, `BOOTSTRAP_ADMIN_TOKEN`, `ANON_RATE_LIMITER` / `TENANT_RATE_LIMITER`, or Workflow binding in `wrangler.local.jsonc` / Worker secrets, or a `BOOTSTRAP_ADMIN_TOKEN` that matches the `fg_<16 hex>_<43 base64url>` API key shape (regenerate it with `openssl rand -base64 32`). |
