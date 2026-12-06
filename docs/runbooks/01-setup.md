# `graphiti-cf` Setup & Deployment Runbook

This 3-pass runbook provisions, deploys, and bootstraps `graphiti-cf` on Cloudflare Workers, D1, Vectorize, Workflows, and Workers AI.

---

## Pass 1: Prerequisites & Secrets Preparation

### 1. Local Toolchain & Dependencies

Ensure you have:
- **Node.js 22+** and **npm**
- **Python 3** (for `scripts/lint-invariants.py`)
- **OpenSSL** (`openssl rand`) for generating cryptographically random secrets
- A **Cloudflare account** authenticated with Wrangler (`npx wrangler login`)

Install dependencies and run the offline verification suite before touching cloud resources:

```bash
npm ci
npm run typecheck
npm run lint
npm run invariants
npm test
```

### 2. Generate Required Platform Secrets

`graphiti-cf` requires three platform secrets at runtime. All three fail closed (`503 server_misconfigured`) if unset:

- `BOOTSTRAP_ADMIN_TOKEN`: Platform-level admin bearer token used to create tenants (`POST /v1/admin/tenants`) and mint initial tenant API keys.
- `API_KEY_PEPPER`: Secret key for `HMAC-SHA256` hashing and verification of `gcf_<key_id>_<secret>` API keys.
- `CONFIRM_TOKEN_SECRET`: Secret key for `HMAC-SHA256` single-use `confirm_token` (`gcfct_...`) generation and verification on destructive operations.

Generate three independent 32-byte base64 values (keep them in your password manager or deployment vault, never commit them to Git):

```bash
openssl rand -base64 32   # BOOTSTRAP_ADMIN_TOKEN
openssl rand -base64 32   # API_KEY_PEPPER
openssl rand -base64 32   # CONFIRM_TOKEN_SECRET
```

### 3. Optional AI Provider Secrets

`wrangler.jsonc` defaults to:
- `DEFAULT_EXTRACTION_PROVIDER`: `"gemini"` (`gemini-2.5-flash`)
- `DEFAULT_DECISION_PROVIDER`: `"workers-ai"` (`@cf/meta/llama-3.1-8b-instruct-fp8-fast`)
- `DEFAULT_EMBEDDING_PROVIDER`: `"workers-ai"` (`@cf/baai/bge-base-en-v1.5`)

Depending on which providers you enable globally in `wrangler.jsonc` or per tenant (`llm_provider`, `embedding_provider`, `decision_provider`), prepare the corresponding API keys:

| Secret Name | Used When Provider Is | Notes |
| :--- | :--- | :--- |
| `GEMINI_API_KEY` | `gemini` (default extraction; optional embedding/decision) | Sent via `x-goog-api-key` header |
| `OPENAI_API_KEY` | `openai` (extraction, embedding, or decision) | Uses `dimensions: 768` for embeddings |
| `TYPESAFE_API_KEY` | `jev` (decision provider via `@typesafe-ai/sdk`) | Uses `JEV_DECISION_MODEL` |
| `OPENAI_COMPAT_API_KEY` | `openai-compat` (extraction provider) | Requires `OPENAI_COMPAT_BASE_URL`, `OPENAI_COMPAT_MODEL`, and host listed in `ALLOWED_AI_HOSTS` |

> **100% Free-Tier Workers AI Mode ($0 AI spend):** To run without any external AI API key, set `"DEFAULT_EXTRACTION_PROVIDER": "workers-ai"` in `wrangler.jsonc` `vars` (and `env.staging.vars` to preserve staging parity). Extraction will use `WORKERS_AI_EXTRACTION_MODEL` (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`).

---

## Pass 2: Provision Cloudflare Infrastructure & Deploy

### 1. Production Environment (Default)

#### 1.1 Create D1 Database

```bash
npx wrangler d1 create graphiti-cf-db
```

Copy the returned `database_id` into `wrangler.jsonc` under `d1_databases[0].database_id`, replacing `<REPLACE_WITH_D1_ID>`.

#### 1.2 Create 768-Dim Cosine Vectorize Index & Metadata Indexes

`graphiti-cf` standardizes on 768-dimension cosine embeddings across `workers-ai`, `gemini`, and `openai`. Create the index and all three metadata indexes required for scoped queries (`tenant_id`, `group_id`, `kind`):

```bash
npx wrangler vectorize create graphiti-cf-vec --dimensions=768 --metric=cosine
npx wrangler vectorize create-metadata-index graphiti-cf-vec --property-name=tenant_id --type=string
npx wrangler vectorize create-metadata-index graphiti-cf-vec --property-name=group_id --type=string
npx wrangler vectorize create-metadata-index graphiti-cf-vec --property-name=kind --type=string
```

#### 1.3 Regenerate Types & Apply D1 Migrations

```bash
npx wrangler types
npx wrangler d1 migrations apply graphiti-cf-db --remote
```

#### 1.4 Upload Worker Secrets

Upload the three required secrets and any AI provider keys you use:

```bash
npx wrangler secret put BOOTSTRAP_ADMIN_TOKEN
npx wrangler secret put API_KEY_PEPPER
npx wrangler secret put CONFIRM_TOKEN_SECRET

# Optional AI provider secrets (upload whichever providers you enable)
npx wrangler secret put GEMINI_API_KEY
# npx wrangler secret put OPENAI_API_KEY
# npx wrangler secret put TYPESAFE_API_KEY
# npx wrangler secret put OPENAI_COMPAT_API_KEY
```

#### 1.5 Deploy Production Worker

```bash
npx wrangler deploy
```

### 2. Staging Environment (`--env staging`)

`wrangler.jsonc` defines an isolated `env.staging` (`name: "graphiti-cf-staging"`) with matching binding keys (`DB`, `VECTORIZE`, `AI`, `ADD_EPISODE_WORKFLOW`, `BUILD_COMMUNITIES_WORKFLOW`) and `-staging` workflow names. Keeping `vars` keys and binding names identical between top-level and `env.staging` is enforced by `scripts/lint-invariants.py`.

1. Create the staging D1 database and update `env.staging.d1_databases[0].database_id` (replacing `<REPLACE_WITH_STAGING_D1_ID>`):

```bash
npx wrangler d1 create graphiti-cf-db-staging
```

2. Create the staging 768-dim cosine Vectorize index and metadata indexes:

```bash
npx wrangler vectorize create graphiti-cf-vec-staging --dimensions=768 --metric=cosine
npx wrangler vectorize create-metadata-index graphiti-cf-vec-staging --property-name=tenant_id --type=string
npx wrangler vectorize create-metadata-index graphiti-cf-vec-staging --property-name=group_id --type=string
npx wrangler vectorize create-metadata-index graphiti-cf-vec-staging --property-name=kind --type=string
```

3. Apply migrations, upload staging secrets, and deploy staging:

```bash
npx wrangler d1 migrations apply graphiti-cf-db-staging --env staging --remote

npx wrangler secret put BOOTSTRAP_ADMIN_TOKEN --env staging
npx wrangler secret put API_KEY_PEPPER --env staging
npx wrangler secret put CONFIRM_TOKEN_SECRET --env staging
npx wrangler secret put GEMINI_API_KEY --env staging

npx wrangler deploy --env staging
```

4. Run the smoke test script against your deployed Worker:

```bash
WORKER_URL="https://graphiti-cf-staging.<your-subdomain>.workers.dev" \
  API_KEY="$BOOTSTRAP_ADMIN_TOKEN" \
  TENANT_ID="personal" \
  bash scripts/smoke-test.sh
```

*(Create the `"personal"` tenant in Pass 3 before running authenticated checks on `/v1/status`.)*

---

## Pass 3: Bootstrap Tenant, Scoped Keys, Optional Access & MCP Clients

Set your Worker URL and bootstrap token in your shell session:

```bash
export WORKER_URL="https://graphiti-cf.<your-subdomain>.workers.dev"
export BOOTSTRAP_ADMIN_TOKEN="<your-bootstrap-admin-token>"
```

### 1. Verify Health Endpoint

```bash
curl -fsS "${WORKER_URL}/health"
# Expected: {"status":"ok"}
```

### 2. Create Your First Tenant

Only `BOOTSTRAP_ADMIN_TOKEN` is accepted on `POST /v1/admin/tenants`. Tenant IDs must be `<= 64` UTF-8 bytes.

```bash
curl -fsS -X POST "${WORKER_URL}/v1/admin/tenants" \
  -H "Authorization: Bearer ${BOOTSTRAP_ADMIN_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{
    "id": "personal",
    "name": "Personal Memory Graph"
  }'
```

To override providers for a specific tenant, optionally include `"llm_provider"`, `"embedding_provider"`, or `"decision_provider"` in the JSON payload.

### 3. Mint Scoped API Keys

Mint keys via `POST /v1/admin/keys`. The raw `api_key` (`gcf_<key_id>_<secret>`) is returned **once** in the creation response and stored in D1 only as an `HMAC-SHA256` hash.

Mint a tenant `admin` key (for migrations, DLQ replay, and key management) and a separate least-privilege `read`+`write` key for daily MCP agents:

```bash
# 1. Tenant admin key (all groups: allowed_group_ids = null)
curl -fsS -X POST "${WORKER_URL}/v1/admin/keys" \
  -H "Authorization: Bearer ${BOOTSTRAP_ADMIN_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{
    "tenant_id": "personal",
    "scopes": ["read", "write", "admin"],
    "allowed_group_ids": null
  }'

# 2. Scoped MCP agent key (read + write only, restricted to group "main")
curl -fsS -X POST "${WORKER_URL}/v1/admin/keys" \
  -H "Authorization: Bearer ${BOOTSTRAP_ADMIN_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{
    "tenant_id": "personal",
    "scopes": ["read", "write"],
    "allowed_group_ids": ["main"]
  }'
```

Verify the minted key against `/v1/status`:

```bash
export GRAPHITI_API_KEY="gcf_<key_id>_<secret>"

curl -fsS "${WORKER_URL}/v1/status" \
  -H "Authorization: Bearer ${GRAPHITI_API_KEY}"
```

### 4. Optional: Harden Edge with Cloudflare Access (Zero Trust)

For production deployments exposed on a custom domain, enable Cloudflare Access JWT verification in addition to Bearer API keys:

1. Attach a custom route/domain to your Worker in the Cloudflare dashboard.
2. Create a **Cloudflare Access Self-Hosted Application** protecting that hostname, plus a **Service Token** (`CF-Access-Client-Id` / `CF-Access-Client-Secret`) for non-browser MCP and CLI clients.
3. Update `wrangler.jsonc` (top-level and/or `env.staging` while preserving `vars` key parity):
   - Set `"workers_dev": false` (mandatory whenever `CF_ACCESS_ENABLED` is `"true"`; enforced by `scripts/lint-invariants.py` so the Access policy cannot be bypassed via `*.workers.dev`).
   - Set `"CF_ACCESS_ENABLED": "true"`.
   - Set `"CF_ACCESS_TEAM_DOMAIN": "<your-team>.cloudflareaccess.com"`.
   - Set `"CF_ACCESS_AUD": "<your-access-application-aud-tag>"`.
4. Validate invariants and redeploy:

```bash
npm run invariants
npx wrangler deploy
```

When enabled, the Worker verifies the `Cf-Access-Jwt-Assertion` RS256 JWT against `https://<CF_ACCESS_TEAM_DOMAIN>/cdn-cgi/access/certs` before checking the `Authorization: Bearer` token.

### 5. Configure MCP Clients (`/mcp`)

`graphiti-cf` exposes a stateless Streamable HTTP MCP endpoint at `POST /mcp` (`GET` and `DELETE` return `405 Method Not Allowed`).

> **CRITICAL `Accept` Header Requirement:** The MCP SDK's `WebStandardStreamableHTTPServerTransport` requires every `POST /mcp` request to send `Accept: application/json, text/event-stream`. Requests missing either media type receive `406 Not Acceptable`.

Verify `/mcp` from the terminal:

```bash
curl -fsS -X POST "${WORKER_URL}/mcp" \
  -H "Authorization: Bearer ${GRAPHITI_API_KEY}" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "tools/list",
    "params": {}
  }'
```

Example MCP client JSON configuration (for Streamable HTTP-capable clients):

```json
{
  "mcpServers": {
    "graphiti-cf": {
      "type": "http",
      "url": "https://graphiti-cf.<your-subdomain>.workers.dev/mcp",
      "headers": {
        "Authorization": "Bearer gcf_<key_id>_<secret>",
        "Accept": "application/json, text/event-stream"
      }
    }
  }
}
```

If Cloudflare Access is enabled, add `"CF-Access-Client-Id"` and `"CF-Access-Client-Secret"` to `"headers"`.
