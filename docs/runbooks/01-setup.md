# `flaregraph` Setup & Deployment Runbook

This 4-pass runbook provisions, deploys, and bootstraps `flaregraph` on Cloudflare Workers Paid, D1, Vectorize, Queues, Workflows, and Workers AI / Gemini.

For Day-2 operations (account pinning, token blast radius, Vectorize metadata checks, Zero Trust `/health` bypass, WAF, token rotation, live tail, and DLQ replay), see [`docs/runbooks/03-cloudflare-deploy-and-troubleshooting.md`](03-cloudflare-deploy-and-troubleshooting.md).

---

## Pass 1: Prerequisites, Local Config & Secrets Preparation

### 1. Local Toolchain & Dependencies

Ensure you have:
- **Node.js 24.19+** and **npm**
- **Python 3** (for `scripts/lint-invariants.py`)
- **OpenSSL** (`openssl rand`) for generating cryptographically random secrets
- A **Cloudflare Workers Paid ($5/month)** account authenticated with Wrangler (`npx wrangler login`)

Install dependencies and run the offline verification suite (`npm run verify` or `npm test`) before touching cloud resources:

```bash
npm ci --ignore-scripts
npm rebuild esbuild workerd
npm run typecheck
npm run lint
npm run invariants
npm test
```

### 2. Create Gitignored `wrangler.local.jsonc`

Tracked `wrangler.jsonc` is a public open-source template: it keeps `<REPLACE_WITH_D1_ID>` / `<REPLACE_WITH_STAGING_D1_ID>` placeholders, `CF_ACCESS_ENABLED: "false"`, empty `CF_ACCESS_AUD` / `CF_ACCESS_TEAM_DOMAIN`, and zero `account_id` or `routes` entries.

Copy the template once to a gitignored local config before provisioning:

```bash
cp wrangler.jsonc wrangler.local.jsonc
```

Paste **all** environment-specific values exclusively into `wrangler.local.jsonc` (never into tracked `wrangler.jsonc`):
- Top-level `"account_id"` (and optionally `env.staging.account_id` if staging lives in a separate Cloudflare account)
- Real D1 `database_id` values (`d1_databases[0].database_id` and `env.staging.d1_databases[0].database_id`)
- Custom domain `"routes"` entries (`custom_domain: true`)
- Cloudflare Access `"CF_ACCESS_ENABLED": "true"`, `"CF_ACCESS_TEAM_DOMAIN"`, and `"CF_ACCESS_AUD"` for **both** top-level production and `env.staging` (mandatory: `npm run invariants` rejects a `wrangler.local.jsonc` with Access disabled, empty Access values, `workers_dev: true`, or `preview_urls: true` in either environment; see Pass 3 step 4)
- Optional account-specific `ratelimits[].namespace_id` values (positive integers, unique per account; staging ids must differ from production). Binding names and `simple` limits must match tracked `wrangler.jsonc`, and `TENANT_DAILY_AI_CALL_LIMIT` / `TENANT_DAILY_WORKFLOW_LIMIT` must stay non-negative integer strings.

Every provisioning, migration, secret, and deploy command below targets `-c wrangler.local.jsonc` (or `npm run deploy:local`). For offline verification, use `npm run verify` / `npm test`; see Pass 2 step 1.5 before using `npm run dev:local`.

### 3. Generate Required Platform Secrets

`flaregraph` requires three platform secrets at runtime. All three fail closed (`503 server_misconfigured`) if unset:

- `BOOTSTRAP_ADMIN_TOKEN`: Platform-level admin bearer token used to create tenants (`POST /v1/admin/tenants`) and mint initial tenant API keys.
- `API_KEY_PEPPER`: Secret key for `HMAC-SHA256` hashing and verification of `fg_<key_id>_<secret>` API keys.
- `CONFIRM_TOKEN_SECRET`: Secret key for `HMAC-SHA256` single-use `confirm_token` (`fgct_...`) generation and verification on destructive operations.

Generate three independent 32-byte base64 values (keep them in your password manager or deployment vault, never commit them to Git):

```bash
openssl rand -base64 32   # BOOTSTRAP_ADMIN_TOKEN
openssl rand -base64 32   # API_KEY_PEPPER
openssl rand -base64 32   # CONFIRM_TOKEN_SECRET
```

### 4. Optional AI Provider Secrets

`wrangler.jsonc` defaults to:
- `DEFAULT_EXTRACTION_PROVIDER`: `"gemini"` (`gemini-3.5-flash-lite`)
- `DEFAULT_DECISION_PROVIDER`: `"gemini"` (`gemini-decision-2`)
- `DEFAULT_EMBEDDING_PROVIDER`: `"gemini"` (`gemini-embedding-001`, truncated to 768 dims)

Depending on which providers you enable globally in `wrangler.local.jsonc` or per tenant (`llm_provider`, `embedding_provider`, `decision_provider`), prepare the corresponding API keys:

| Secret Name | Used When Provider Is | Notes |
| :--- | :--- | :--- |
| `GEMINI_API_KEY` | `gemini` (default extraction, embedding, and decision) | Sent via `x-goog-api-key` header |
| `OPENAI_API_KEY` | `openai` (extraction, embedding, or decision) | Uses `dimensions: 768` for embeddings |
| `TYPESAFE_API_KEY` | `jev` (decision provider via `@typesafe-ai/sdk`) | Uses `JEV_DECISION_MODEL` |
| `OPENAI_COMPAT_API_KEY` | `openai-compat` (extraction provider) | Requires `OPENAI_COMPAT_BASE_URL`, `OPENAI_COMPAT_MODEL`, and host listed in `ALLOWED_AI_HOSTS` |

> **Cloudflare-hosted Workers AI mode (10,000 Neurons/day free allowance, then billed per Neuron):** To run without any external AI API key, set `"DEFAULT_EXTRACTION_PROVIDER": "workers-ai"`, `"DEFAULT_DECISION_PROVIDER": "workers-ai"`, and `"DEFAULT_EMBEDDING_PROVIDER": "workers-ai"` in `wrangler.local.jsonc` `vars` (and `env.staging.vars` to preserve staging parity). Extraction will use `CLOUDFLARE_AI_EXTRACTION_MODEL` (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`), decisions will use `CLOUDFLARE_AI_DECISION_MODEL` (`@cf/meta/llama-4-scout-17b-16e-instruct`), and embeddings will use `CLOUDFLARE_AI_EMBEDDING_MODEL` (`@cf/baai/bge-base-en-v1.5`).

---

## Pass 2: Provision Cloudflare Infrastructure & Deploy

### 1. Production Environment (Default)

#### 1.1 Create D1 Database

```bash
npx wrangler d1 create flaregraph-db -c wrangler.local.jsonc
```

Copy the returned `database_id` into gitignored `wrangler.local.jsonc` under `d1_databases[0].database_id`, replacing `<REPLACE_WITH_D1_ID>`. Also configure your custom production domain route in `wrangler.local.jsonc` (production sets `"workers_dev": false` and `"preview_urls": false`):

```jsonc
"account_id": "<YOUR_CLOUDFLARE_ACCOUNT_ID>",
"workers_dev": false,
"preview_urls": false,
"routes": [
  { "pattern": "flaregraph.yourdomain.com", "custom_domain": true }
]
```

#### 1.2 Create 768-Dim Cosine Vectorize Index & Metadata Indexes

`flaregraph` standardizes on 768-dimension cosine embeddings across `workers-ai`, `gemini`, and `openai`. Create the index and all three metadata indexes **before** ingesting any vectors so scoped queries (`tenant_id`, `group_id`, `kind`) work immediately:

```bash
npx wrangler vectorize create flaregraph-vec --dimensions=768 --metric=cosine -c wrangler.local.jsonc
npx wrangler vectorize create-metadata-index flaregraph-vec --property-name=tenant_id --type=string -c wrangler.local.jsonc
npx wrangler vectorize create-metadata-index flaregraph-vec --property-name=group_id --type=string -c wrangler.local.jsonc
npx wrangler vectorize create-metadata-index flaregraph-vec --property-name=kind --type=string -c wrangler.local.jsonc
```

#### 1.2.1 Create Cloudflare Queues (Ingest Buffer + DLQ)

```bash
npx wrangler queues create flaregraph-ingest -c wrangler.local.jsonc
npx wrangler queues create flaregraph-ingest-dlq -c wrangler.local.jsonc
```

#### 1.3 Refresh Binding Types & Apply D1 Migrations

Always run `npm run types` (which wraps `wrangler types --include-runtime=false`) so you only update binding types without regenerating the 17k-line runtime types file:

```bash
npm run types
npx wrangler d1 migrations apply flaregraph-db --remote -c wrangler.local.jsonc
```

#### 1.4 Upload Worker Secrets

Upload the three required secrets and any AI provider keys you use (append `--env=""` if you want to silence Wrangler's multi-environment warning when targeting top-level production):

```bash
npx wrangler secret put BOOTSTRAP_ADMIN_TOKEN -c wrangler.local.jsonc
npx wrangler secret put API_KEY_PEPPER -c wrangler.local.jsonc
npx wrangler secret put CONFIRM_TOKEN_SECRET -c wrangler.local.jsonc

# Optional AI provider secrets (upload whichever providers you enable)
npx wrangler secret put GEMINI_API_KEY -c wrangler.local.jsonc
# npx wrangler secret put OPENAI_API_KEY -c wrangler.local.jsonc
# npx wrangler secret put TYPESAFE_API_KEY -c wrangler.local.jsonc
# npx wrangler secret put OPENAI_COMPAT_API_KEY -c wrangler.local.jsonc
```

#### 1.5 Local Dev & Deploy Production Worker

Because `wrangler.local.jsonc` defines `env.staging` alongside the top-level production configuration, pass `--env=""` to explicitly target the top-level production environment and suppress Wrangler's multi-environment warning (the `dev:local` and `deploy:local` scripts include this flag automatically).

> **Safety warning for `wrangler dev`:** Offline verification uses `npm run verify` / `npm test`. Because `npm run dev:local` passes `--env=""` (targeting production `flaregraph-vec`), interactive remote `wrangler dev` MUST target `--env staging` (`flaregraph-vec-staging`) or a dedicated dev index, never `--env=""` production `flaregraph-vec`.

Wrangler does not provide a local Vectorize implementation. Before running interactive `wrangler dev` against staging, provision the staging resources in [Section 2 below](#2-staging-environment---env-staging) (staging D1 database, `flaregraph-vec-staging` Vectorize index + metadata indexes, and staging queues) and enable `"remote": true` on the staging (or dedicated development) Vectorize binding in gitignored `wrangler.local.jsonc`:

```jsonc
"vectorize": [
  {
    "binding": "VECTORIZE",
    "index_name": "flaregraph-vec-staging",
    "remote": true
  }
]
```

Apply migrations to the local staging D1 database and create gitignored `.dev.vars.staging` with your three required platform secrets (plus any external AI provider key you enable, such as `GEMINI_API_KEY`; Wrangler loads `.dev.vars.<env>` automatically for `--env staging`):

```bash
npx wrangler d1 migrations apply flaregraph-db-staging --env staging --local -c wrangler.local.jsonc

cat <<'EOF' > .dev.vars.staging
BOOTSTRAP_ADMIN_TOKEN=<your-staging-bootstrap-admin-token>
API_KEY_PEPPER=<your-staging-api-key-pepper>
CONFIRM_TOKEN_SECRET=<your-staging-confirm-token-secret>
GEMINI_API_KEY=<your-gemini-api-key>
EOF
chmod 600 .dev.vars.staging
```

Then run interactive remote dev against staging:

```bash
npx wrangler dev -c wrangler.local.jsonc --env staging
```

Deploy production (`--env=""` explicitly targets top-level production):

```bash
npm run deploy:local
# Equivalent: npx wrangler deploy -c wrangler.local.jsonc --env=""
```

### 2. Staging Environment (`--env staging`)

`wrangler.jsonc` defines an isolated `env.staging` (`name: "flaregraph-staging"`) with matching binding keys (`DB`, `VECTORIZE`, `AI`, `INGEST_QUEUE`, `ADD_EPISODE_WORKFLOW`, `BUILD_COMMUNITIES_WORKFLOW`, `REEMBED_GRAPH_WORKFLOW`) and `-staging` workflow/queue names. Keeping `vars` keys, bindings, queues, and triggers identical between top-level and `env.staging` is enforced by `scripts/lint-invariants.py`.

1. Create the staging D1 database and paste the returned `database_id` into `wrangler.local.jsonc` under `env.staging.d1_databases[0].database_id` (replacing `<REPLACE_WITH_STAGING_D1_ID>`):

```bash
npx wrangler d1 create flaregraph-db-staging -c wrangler.local.jsonc
```

Staging is never public on `workers.dev`: tracked `wrangler.jsonc` sets `env.staging.workers_dev: false` and `preview_urls: false`, and `wrangler.local.jsonc` must give staging its own custom route under `env.staging.routes` protected by Cloudflare Access (`CF_ACCESS_ENABLED: "true"` with its own AUD). Because Wrangler inherits top-level `route`/`routes` into environments that omit them, always declare explicit, non-overlapping `env.staging.routes` whenever top-level routes are configured so staging never takes over production routes.

2. Create the staging 768-dim cosine Vectorize index and metadata indexes:

```bash
npx wrangler vectorize create flaregraph-vec-staging --dimensions=768 --metric=cosine -c wrangler.local.jsonc
npx wrangler vectorize create-metadata-index flaregraph-vec-staging --property-name=tenant_id --type=string -c wrangler.local.jsonc
npx wrangler vectorize create-metadata-index flaregraph-vec-staging --property-name=group_id --type=string -c wrangler.local.jsonc
npx wrangler vectorize create-metadata-index flaregraph-vec-staging --property-name=kind --type=string -c wrangler.local.jsonc
```

2.1. Create the staging Cloudflare Queues:

```bash
npx wrangler queues create flaregraph-ingest-staging -c wrangler.local.jsonc
npx wrangler queues create flaregraph-ingest-dlq-staging -c wrangler.local.jsonc
```

3. Apply migrations, upload staging secrets, and deploy staging:

```bash
npx wrangler d1 migrations apply flaregraph-db-staging --env staging --remote -c wrangler.local.jsonc

npx wrangler secret put BOOTSTRAP_ADMIN_TOKEN --env staging -c wrangler.local.jsonc
npx wrangler secret put API_KEY_PEPPER --env staging -c wrangler.local.jsonc
npx wrangler secret put CONFIRM_TOKEN_SECRET --env staging -c wrangler.local.jsonc
npx wrangler secret put GEMINI_API_KEY --env staging -c wrangler.local.jsonc

npx wrangler deploy --env staging -c wrangler.local.jsonc
```

4. After bootstrapping your tenant and minting a dedicated least-privilege smoke-test `fg_` key in Pass 3 (step 3.1), run the smoke test script against your deployed Worker (never pass `BOOTSTRAP_ADMIN_TOKEN` to smoke probes):

```bash
WORKER_URL="https://flaregraph-staging.yourdomain.com" \
  API_KEY="${SMOKE_TEST_API_KEY}" \
  bash scripts/smoke-test.sh
```

*(Note: `scripts/smoke-test.sh` probes `/health`, unauthenticated `/v1/status` (`401`), authenticated `/v1/status` (`200`), read-only proof `POST /v1/graph/clear?dry_run=true` (`403`), `GET /mcp` (`405`), and `POST /mcp` `tools/list` (`200`). Use a dedicated `fg_` `read`-only key scoped to an empty synthetic group such as `["smoke"]` so `/v1/status` returns `200` while blocking access to real graph groups. If Cloudflare Access protects the target hostname, also export `SMOKE_CF_ACCESS_CLIENT_ID` / `SMOKE_CF_ACCESS_CLIENT_SECRET` or `CF_ACCESS_CLIENT_ID` / `CF_ACCESS_CLIENT_SECRET` before invoking `scripts/smoke-test.sh`.)*

---

## Pass 3: Bootstrap Tenant, Scoped Keys, Required Access & MCP Clients

Set your custom domain Worker URL and bootstrap token in your shell session:

```bash
export WORKER_URL="https://flaregraph.yourdomain.com"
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

Mint keys via `POST /v1/admin/keys`. The raw `api_key` (`fg_<key_id>_<secret>`) is returned **once** in the creation response and stored in D1 only as an `HMAC-SHA256` hash.

Mint a tenant `admin` key (for migrations, DLQ replay, and key management) and a separate least-privilege `read`+`write` key for daily MCP agents:

```bash
# 1. Tenant admin key (all groups: allowed_group_ids = null)
curl -fsS -X POST "${WORKER_URL}/v1/admin/keys" \
  -H "Authorization: Bearer ${BOOTSTRAP_ADMIN_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{
    "tenant_id": "personal",
    "label": "tenant-admin",
    "scopes": ["read", "write", "admin"],
    "allowed_group_ids": null
  }'

# 2. Scoped MCP agent key (read + write only, restricted to group "main")
curl -fsS -X POST "${WORKER_URL}/v1/admin/keys" \
  -H "Authorization: Bearer ${BOOTSTRAP_ADMIN_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{
    "tenant_id": "personal",
    "label": "mcp-agent-main",
    "scopes": ["read", "write"],
    "allowed_group_ids": ["main"]
  }'
```

#### 3.1 Mint Dedicated Least-Privilege Smoke-Test Key

For manual and CI deploy smoke probes (`SMOKE_TEST_API_KEY`), mint a dedicated `fg_` `read`-only key scoped to an empty synthetic group (`allowed_group_ids: ["smoke"]`) so `GET /v1/status` returns `200`, `POST /v1/graph/clear?dry_run=true` returns `403`, `POST /mcp` `tools/list` returns `200`, and a leaked smoke key cannot read or write any real tenant graph data:

```bash
curl -fsS -X POST "${WORKER_URL}/v1/admin/keys" \
  -H "Authorization: Bearer ${BOOTSTRAP_ADMIN_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{
    "tenant_id": "personal",
    "label": "ci-smoke-probe",
    "scopes": ["read"],
    "allowed_group_ids": ["smoke"]
  }'
```

Verify your tenant agent key against `/v1/status`:

```bash
export FLAREGRAPH_API_KEY="fg_<key_id>_<secret>"

curl -fsS "${WORKER_URL}/v1/status" \
  -H "Authorization: Bearer ${FLAREGRAPH_API_KEY}"
```

*(Note: do not set `allowed_group_ids: []` for `SMOKE_TEST_API_KEY`, because `GET /v1/status` returns `403 group_forbidden` for empty `allowed_group_ids` and would fail `scripts/smoke-test.sh` check 3/6. Using an empty synthetic group `["smoke"]` keeps real tenant groups inaccessible while allowing all 6 smoke probes to pass. Because `dlq_pending` is filtered by `allowed_group_ids`, a `["smoke"]`-scoped key only sees DLQ failures in `"smoke"`; for tenant-wide DLQ backlog alerting via `scripts/heartbeat.sh --max-dlq 0`, use a separate read-only monitoring key with `allowed_group_ids: null`.)*

### 3.2 Optional: Register Canonical Project `group_id`s

Registering at least one group in D1 enables strict `group_id` validation for your tenant: any `add_memory` or `add_triplet` targeting an unregistered `group_id` fails with `400 unknown_group` and returns the valid list so agents self-correct without rotating API keys.

```bash
# Use the admin key (allowed_group_ids: null) minted in Step 3 #1
curl -fsS -X POST "${WORKER_URL}/v1/groups" \
  -H "Authorization: Bearer ${FLAREGRAPH_ADMIN_KEY}" \
  -H "Content-Type: application/json" \
  -d '{"group_id":"personal","description":"Cross-project preferences and context"}'
```

You can also register new projects at any time from MCP clients using the `register_group` tool and inspect them via `list_groups` or `get_status`.

### 4. Required: Cloudflare Access (Zero Trust)

Every deployed production and staging Worker must enable Cloudflare Access JWT verification in addition to Bearer API keys. There is no supported opt-out: `npm run invariants` (also run by `deploy.yml` against the materialized config) fails when either environment in `wrangler.local.jsonc` lacks it. Complete these steps before the first deploy:

1. Attach a custom route/domain to your Worker in `wrangler.local.jsonc` and in the Cloudflare dashboard.
2. Create a **Cloudflare Access Self-Hosted Application** protecting that hostname, plus a **Service Token** (`CF-Access-Client-Id` / `CF-Access-Client-Secret`) for non-browser MCP and CLI clients, and a separate **Bypass** application for `/health` (see [`docs/runbooks/03-cloudflare-deploy-and-troubleshooting.md`](03-cloudflare-deploy-and-troubleshooting.md#3-zero-trust-access-health-bypass--waf-guardrails)).
3. Update gitignored `wrangler.local.jsonc` (top-level **and** `env.staging`, preserving `vars` key parity):
   - Set `"workers_dev": false` and `"preview_urls": false` (enforced by `scripts/lint-invariants.py` so the Access policy cannot be bypassed via `*.workers.dev` or preview URLs).
   - Set `"CF_ACCESS_ENABLED": "true"`.
   - Set `"CF_ACCESS_TEAM_DOMAIN": "<your-team>.cloudflareaccess.com"`.
   - Set `"CF_ACCESS_AUD": "<your-access-application-aud-tag>"`.
4. Validate invariants and redeploy:

```bash
npm run invariants
npm run deploy:local
# Equivalent: npx wrangler deploy -c wrangler.local.jsonc --env=""
```

The Worker parses `CF_ACCESS_ENABLED` case-insensitively with surrounding whitespace ignored, and missing or unrecognized values fail closed with `503` instead of disabling Access enforcement. When enabled, the Worker verifies the `Cf-Access-Jwt-Assertion` RS256 JWT against `https://<CF_ACCESS_TEAM_DOMAIN>/cdn-cgi/access/certs` before checking the `Authorization: Bearer` token.

### 5. Configure MCP Clients (`/mcp`)

`flaregraph` exposes a stateless Streamable HTTP MCP endpoint at `POST /mcp` (`GET` and `DELETE` return `405 Method Not Allowed`).

> **CRITICAL `Accept` Header Requirement:** The MCP SDK's `WebStandardStreamableHTTPServerTransport` requires every `POST /mcp` request to send `Accept: application/json, text/event-stream`. Requests missing either media type receive `406 Not Acceptable`.

Verify `/mcp` from the terminal:

```bash
curl -fsS -X POST "${WORKER_URL}/mcp" \
  -H "Authorization: Bearer ${FLAREGRAPH_API_KEY}" \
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
    "flaregraph": {
      "type": "http",
      "url": "https://flaregraph.yourdomain.com/mcp",
      "headers": {
        "Authorization": "Bearer fg_<key_id>_<secret>",
        "Accept": "application/json, text/event-stream"
      }
    }
  }
}
```

If Cloudflare Access is enabled, add `"CF-Access-Client-Id"` and `"CF-Access-Client-Secret"` to `"headers"`.

---

## Pass 4: GitHub Actions CI Deploy Configuration

Automated deployments in `.github/workflows/deploy.yml` use GitHub Environments (`staging` and `production`) to isolate credentials and branch approvals while keeping real Wrangler configuration out of Git.

> **Workflow behavior:** `.github/workflows/deploy.yml` triggers after `CI` (`ci.yml`) succeeds via `workflow_run` (or manual `workflow_dispatch`), validates `WRANGLER_LOCAL_JSONC` via `scripts/lint-invariants.py`, fails closed if remote D1 migrations are pending (`wrangler d1 migrations list DB --remote`), deploys using `-c wrangler.local.jsonc`, probes `/health`, hybrid PQC TLS, and `scripts/smoke-test.sh` (`/v1/status`, `403` read-only proof, `/mcp`), and rolls back automatically on failure. Apply any new forward-only D1 migrations manually before deploying code that requires them.

### 1. Repository-Level Variable

Under **Settings -> Secrets and variables -> Actions -> Variables (Repository)**:

| Variable | Value | Status | Purpose |
| :--- | :--- | :--- | :--- |
| `vars.CF_DEPLOY_ENABLED` | `"true"` | Active in `deploy.yml` | Master toggle enabling automated deploys (manual `workflow_dispatch` runs remain available when unset or `"false"`). |

### 2. Environment-Scoped Secrets & Variables (`staging` and `production`)

Configure the following **exclusively inside each GitHub Environment** (**Settings -> Environments -> `staging`** and **`production`**). **Delete any repository-level copies** of these secrets so an unapproved branch or workflow run cannot access deployment or smoke-test credentials.

**Environment-scoped Secrets:**

| Secret Name | Status | Purpose |
| :--- | :--- | :--- |
| `CLOUDFLARE_API_TOKEN` | Active in `deploy.yml` | Scoped Cloudflare API token authorized to list remote D1 migrations, deploy the target Worker, and trigger `wrangler rollback` (new D1 migrations are applied manually before deploying). |
| `CLOUDFLARE_ACCOUNT_ID` | Active in `deploy.yml` | Target Cloudflare account ID for that environment. |
| `WRANGLER_LOCAL_JSONC` | Active in `deploy.yml` | Base64-encoded contents of the environment's `wrangler.local.jsonc` (`base64 < wrangler.local.jsonc`; real D1 IDs, custom routes, Access AUD/team domain), materialized transiently with `0600` permissions after `npm ci` and deleted in a final `if: always()` step. |
| `SMOKE_TEST_API_KEY` | Active in `deploy.yml` | Dedicated least-privilege `fg_` `read` key (`scopes: ["read"]`, `allowed_group_ids: ["smoke"]`) minted in Pass 3 step 3.1. Never use `BOOTSTRAP_ADMIN_TOKEN`. Note: a `["smoke"]`-scoped key only reports `dlq_pending` for `"smoke"`; use a dedicated read-only key with `allowed_group_ids: null` for tenant-wide DLQ backlog monitoring. |
| `SMOKE_CF_ACCESS_CLIENT_ID` | Active in `deploy.yml` | Cloudflare Access Service Token client ID for post-deploy probes (when Access is enabled for that environment). |
| `SMOKE_CF_ACCESS_CLIENT_SECRET` | Active in `deploy.yml` | Cloudflare Access Service Token client secret for post-deploy probes. |
| `WORKER_URL` | Active in `deploy.yml` | Required post-deploy smoke/health probe base URL (`https://...`; stored as a secret to prevent cleartext exposure in public workflow logs; deploy fails closed if unset). |

**Environment-scoped Variables:**

| Variable Name | Example / Value | Status | Purpose |
| :--- | :--- | :--- | :--- |
| `vars.SMOKE_ACCESS_REQUIRED` | `"true"` (required now that Access is mandatory for every deployed environment) | Active in `deploy.yml` | Signals whether the post-deploy smoke probe must enforce Cloudflare Access headers (`SMOKE_CF_ACCESS_CLIENT_ID` / `SMOKE_CF_ACCESS_CLIENT_SECRET`), verify unauthenticated Access-less requests are rejected, and fail closed if missing. |

### 3. GitHub Environment Branch Protection & Reviewers

Configure deployment branch policies in **Settings -> Environments**:

| GitHub Environment | Allowed Branches | Protection Rules |
| :--- | :--- | :--- |
| `staging` | `staging`, `main` | Restricted to selected branches (`staging`, `main`). |
| `production` | `main` | Restricted to `main` only **plus** at least one **Required reviewer** before deployment executes. |

> **Shared-account blast-radius note:** If `staging` and `production` share a single Cloudflare account (`CLOUDFLARE_ACCOUNT_ID`), a Cloudflare API token with account-wide Workers/D1/Vectorize/Queues edit permissions can technically modify both environments. Restrict the `staging` token as tightly as Cloudflare permissions allow, or isolate `staging` and `production` into separate Cloudflare accounts for hard blast-radius separation. See [`docs/runbooks/03-cloudflare-deploy-and-troubleshooting.md`](03-cloudflare-deploy-and-troubleshooting.md#1-account-pinning--shared-account-blast-radius) for details.
