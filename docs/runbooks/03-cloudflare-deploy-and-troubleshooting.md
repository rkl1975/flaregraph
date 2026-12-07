# Runbook 03: Cloudflare Production Setup, Zero Trust & Troubleshooting

This runbook walks through deploying `flaregraph` to a Cloudflare account with a custom subdomain, Cloudflare Access Zero Trust, WAF Rate Limiting, Gemini API secrets, and live troubleshooting via Workers Logs, Traces, `wrangler tail`, `X-Request-Id`, and D1 DLQ.

---

## 1. Prerequisites & Account Pinning

If your local Wrangler CLI is logged into multiple Cloudflare accounts, always pin the target account before running any provisioning or deploy command:

1. List connected accounts and copy the target `Account ID`:
   ```bash
   npx wrangler whoami
   ```
2. Export `CLOUDFLARE_ACCOUNT_ID` in your shell (or pin `"account_id": "<ACCOUNT_ID>"` in `wrangler.jsonc` for a single-owner deployment):
   ```bash
   export CLOUDFLARE_ACCOUNT_ID="<YOUR_CLOUDFLARE_ACCOUNT_ID>"
   ```

---

## 2. Provision D1, 768-Dim Vectorize & Metadata Indexes

> **Critical:** Create all three Vectorize metadata indexes (`tenant_id`, `group_id`, `kind`) **before** upserting any vectors. Vectorize requires metadata indexes to exist prior to ingestion for filtered queries to return results.

```bash
# 1. Create D1 database
npx wrangler d1 create flaregraph-db

# 2. Paste the returned database_id into wrangler.jsonc (d1_databases[0].database_id)
#    Repeat with flaregraph-db-staging for env.staging if deploying staging.

# 3. Apply forward-only D1 migrations
npx wrangler d1 migrations apply flaregraph-db --remote

# 4. Create 768-dim cosine Vectorize index
npx wrangler vectorize create flaregraph-vec --dimensions=768 --metric=cosine

# 5. Create required string metadata indexes BEFORE first write
npx wrangler vectorize create-metadata-index flaregraph-vec --property-name=tenant_id --type=string
npx wrangler vectorize create-metadata-index flaregraph-vec --property-name=group_id --type=string
npx wrangler vectorize create-metadata-index flaregraph-vec --property-name=kind --type=string

# 6. Create Cloudflare Queues (ingest buffer + DLQ)
npx wrangler queues create flaregraph-ingest
npx wrangler queues create flaregraph-ingest-dlq
```

Verify metadata indexes are active:
```bash
npx wrangler vectorize list-metadata-index flaregraph-vec
```

---

## 3. Configure Custom Subdomain, `workers_dev: false` & Cloudflare Access

To prevent anyone from bypassing your zone WAF or Cloudflare Access via `*.workers.dev`:

1. Add your custom domain route in `wrangler.jsonc` and disable `workers_dev`:
   ```jsonc
   "workers_dev": false,
   "preview_urls": false,
   "routes": [
     { "pattern": "flaregraph.yourdomain.com", "custom_domain": true }
   ]
   ```
2. In **Cloudflare Zero Trust -> Access -> Applications**:
   - Create a **Self-hosted** application for `flaregraph.yourdomain.com`.
   - Create a **Service Auth** policy allowing your Cloudflare Access **Service Token** (`CF-Access-Client-Id` / `CF-Access-Client-Secret`) for MCP clients and scripts.
   - Create a separate **Bypass** application specifically for `flaregraph.yourdomain.com/health` so automated deploy probes (`/health` only returns `{"status":"ok"}`) succeed without triggering `wrangler rollback`.
   - Copy your **Team Domain** (`<team>.cloudflareaccess.com`) and **Application Audience (AUD) Tag**.
3. Set Access vars in `wrangler.jsonc`:
   ```jsonc
   "CF_ACCESS_ENABLED": "true",
   "CF_ACCESS_TEAM_DOMAIN": "<team>.cloudflareaccess.com",
   "CF_ACCESS_AUD": "<APPLICATION_AUD_TAG>"
   ```
4. Verify invariants pass (confirms `workers_dev: false` when `CF_ACCESS_ENABLED: "true"`):
   ```bash
   python3 scripts/lint-invariants.py
   ```

---

## 4. Configure Encrypted Secrets & Gemini Spend Guardrails

Generate 256-bit core secrets and upload via `wrangler secret put` (never commit secrets or `.dev.vars`):

```bash
# Generate locally and copy into each prompt
openssl rand -base64 32

npx wrangler secret put BOOTSTRAP_ADMIN_TOKEN
npx wrangler secret put API_KEY_PEPPER
npx wrangler secret put CONFIRM_TOKEN_SECRET
npx wrangler secret put GEMINI_API_KEY
```

**Optional AI secrets** (only if enabling those providers):
```bash
npx wrangler secret put OPENAI_API_KEY
npx wrangler secret put TYPESAFE_API_KEY
```

**Recommended spend guardrails:**
- Set a monthly budget alert / hard cap in your Google Cloud / Gemini API billing console.
- In Cloudflare Dashboard -> your zone -> **Security -> WAF -> Rate limiting rules**, add rate limits on `flaregraph.yourdomain.com` for:
  - `POST /v1/episodes` and `POST /mcp` (e.g., 30 req/min per IP)
  - `POST /v1/communities/build` and `POST /v1/sagas/*/summarize` (e.g., 5 req/min per IP)

---

## 5. Deploy & Bootstrap First Tenant

```bash
npx wrangler deploy
```

1. Verify liveness:
   ```bash
   curl -i https://flaregraph.yourdomain.com/health
   ```
   Confirm `200 {"status":"ok"}` plus `Strict-Transport-Security`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, and `Cache-Control: no-store`.
2. Bootstrap your first tenant and scoped API key (see `docs/runbooks/01-setup.md` Pass 3 for exact `curl` payloads).
3. *(Optional, single-tenant)* Once your tenant API keys are minted, you can remove `BOOTSTRAP_ADMIN_TOKEN` via `npx wrangler secret delete BOOTSTRAP_ADMIN_TOKEN` until you need to provision another tenant.

---

## 6. Rotating & Recreating Tokens

All commands below assume `export CLOUDFLARE_ACCOUNT_ID="<YOUR_CLOUDFLARE_ACCOUNT_ID>"` when logged into multiple accounts.

- **`BOOTSTRAP_ADMIN_TOKEN` (safe to rotate anytime):**
  ```bash
  openssl rand -base64 32 | npx wrangler secret put BOOTSTRAP_ADMIN_TOKEN
  ```
- **Tenant MCP / Admin `fg_...` API keys:**
  Mint a replacement key (include `CF-Access-Client-Id` and `CF-Access-Client-Secret` headers when Cloudflare Access is enabled):
  ```bash
  curl -fsS -X POST "https://flaregraph.yourdomain.com/v1/admin/keys" \
    -H "CF-Access-Client-Id: ${CF_ACCESS_CLIENT_ID}" \
    -H "CF-Access-Client-Secret: ${CF_ACCESS_CLIENT_SECRET}" \
    -H "Authorization: Bearer ${BOOTSTRAP_ADMIN_TOKEN}" \
    -H "Content-Type: application/json" \
    -d '{"tenant_id":"personal","scopes":["read","write"],"allowed_group_ids":null}'
  ```
  Revoke an old key once clients are updated (two-phase `dry_run` -> `confirm_token`):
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
  In **Cloudflare Zero Trust -> Access -> Service Auth -> Service Tokens**, click **Refresh** on your existing token to extend its expiry, or create a new Service Token, attach it to your Access policy, update your MCP client headers, and revoke the old token.
- **`CONFIRM_TOKEN_SECRET` (safe to rotate anytime):**
  ```bash
  openssl rand -base64 32 | npx wrangler secret put CONFIRM_TOKEN_SECRET
  ```
  Only invalidates in-flight 10-minute `dry_run` confirmation tokens.
- **`API_KEY_PEPPER` (do not rotate casually):**
  Rotating `API_KEY_PEPPER` invalidates every existing `fg_...` API key hash stored in D1. If you rotate it intentionally, mint fresh `fg_...` keys afterward using `BOOTSTRAP_ADMIN_TOKEN`.

---

## 7. Troubleshooting on Cloudflare

### Live Tail (`wrangler tail`)
Stream live structured JSON logs directly in your terminal:
```bash
npx wrangler tail --format pretty
```

### Correlating Requests with `X-Request-Id`
- Every `/v1/*` and `/mcp` response includes an `X-Request-Id` header (pass your own `X-Request-Id` header or copy the generated UUID from the response).
- Search Cloudflare Dashboard -> **Workers & Pages -> `flaregraph` -> Observability -> Logs** by `request_id` to see the exact `http_request_completed` log (`method`, `path`, `status`, `duration_ms`, `tenant_id`, `key_id`) and any redacted error or fallback warning.
- `observability.traces.head_sampling_rate` is set to `0.1` (10% trace sampling) while `logs.head_sampling_rate` is `1` (100% structured logs).

### Inspecting & Replaying Failed Ingestion Workflows (DLQ)
When `AddEpisodeWorkflow` hits an unrecoverable error, it persists a redacted failure record in D1 `ingestion_dlq`:
```bash
# List pending DLQ entries
curl -fsS "https://flaregraph.yourdomain.com/v1/admin/dlq" \
  -H "Authorization: Bearer ${ADMIN_KEY}"

# Replay a specific DLQ entry after fixing the root cause
curl -fsS -X POST "https://flaregraph.yourdomain.com/v1/admin/dlq/${DLQ_ID}/replay" \
  -H "Authorization: Bearer ${ADMIN_KEY}"
```

### Common Error Codes
| Status | Error Code | Likely Cause & Fix |
| :--- | :--- | :--- |
| `401` | `cf_access_unauthorized` | Missing/expired `Cf-Access-Jwt-Assertion` or wrong `CF_ACCESS_AUD` / `CF_ACCESS_TEAM_DOMAIN`. |
| `403` | `feature_disabled` | Calling `/v1/admin/reembed` while `FEATURE_BULK_REEMBED` is `"false"`. |
| `403` | `confirm_token_required` | Call with `dry_run=true` first, then resubmit with `confirm_token` / `X-Confirm-Token`. |
| `502` | `provider_request_failed` | Upstream Gemini/OpenAI/Jev error. Check Cloudflare Logs for the redacted server-side `AI provider error` entry. |
| `503` | `server_misconfigured` | Missing `DB`, `VECTORIZE`, `CONFIRM_TOKEN_SECRET`, or Workflow binding in `wrangler.jsonc` / secrets. |
